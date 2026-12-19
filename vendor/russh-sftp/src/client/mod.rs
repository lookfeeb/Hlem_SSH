pub mod error;
pub mod fs;
mod handler;
pub mod rawsession;
mod session;

pub use handler::Handler;
pub use rawsession::RawSftpSession;
pub use session::SftpSession;

use bytes::Bytes;
use tokio::{
    io::{self, AsyncRead, AsyncWrite, AsyncWriteExt},
    select,
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;

use crate::{error::Error, protocol::Packet, utils::read_packet};

macro_rules! into_wrap {
    ($handler:expr) => {
        match $handler.await {
            Err(error) => Err(error.into()),
            Ok(()) => Ok(()),
        }
    };
}

#[derive(Clone, Debug)]
pub struct Config {
    /// Maximum size of a single packet in bytes. Default: 256 KiB.
    pub max_packet_len: u32,
    /// Maximum number of concurrent in-flight write requests. Default: 8.
    pub max_concurrent_writes: usize,
    /// Upper bound for the number of concurrent in-flight read requests.
    /// Default: 128.
    ///
    /// Mirror of [`Self::max_concurrent_writes`] in spirit, but the read path
    /// uses *adaptive* pipelining: the actual depth starts small (8) and grows
    /// by one per completed READ response, capped at this value. This lets
    /// short-lived or low-bandwidth connections avoid blasting the SSH window
    /// with 128 requests up front while still saturating high-BDP links.
    /// Setting this to 1 forces strict serial reads (legacy behaviour).
    ///
    /// [`File`]: crate::client::fs::File
    /// [`AsyncRead`]: tokio::io::AsyncRead
    pub max_concurrent_reads: usize,
    /// Timeout in seconds for each request. Default: 10.
    pub request_timeout_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_packet_len: 262144,
            // 提升单流/续传写管线深度至 32，高延迟链路下显著提升上传吞吐。
            max_concurrent_writes: 32,
            max_concurrent_reads: 128,
            request_timeout_secs: 10,
        }
    }
}

/// 单个 SFTP 响应包的最大合法长度（4 MiB），防止异常/恶意长度字段触发 OOM。
const MAX_INCOMING_PACKET_LEN: u32 = 4 * 1024 * 1024;

async fn execute_handler<H>(bytes: &mut Bytes, handler: &mut H) -> Result<(), error::Error>
where
    H: Handler + Send,
{
    match Packet::try_from(bytes)? {
        Packet::Version(p) => into_wrap!(handler.version(p)),
        Packet::Status(p) => into_wrap!(handler.status(p)),
        Packet::Handle(p) => into_wrap!(handler.handle(p)),
        Packet::Data(p) => into_wrap!(handler.data(p)),
        Packet::Name(p) => into_wrap!(handler.name(p)),
        Packet::Attrs(p) => into_wrap!(handler.attrs(p)),
        Packet::ExtendedReply(p) => into_wrap!(handler.extended_reply(p)),
        _ => Err(error::Error::UnexpectedBehavior(
            "A packet was received that could not be processed.".to_owned(),
        )),
    }
}

async fn process_handler<S, H>(stream: &mut S, handler: &mut H) -> Result<(), Error>
where
    S: AsyncRead + Unpin,
    H: Handler + Send,
{
    let mut bytes = read_packet(stream, MAX_INCOMING_PACKET_LEN).await?;
    Ok(execute_handler(&mut bytes, handler).await?)
}

/// Run processing stream as SFTP client. Is a simple handler of incoming
/// and outgoing packets. Can be used for non-standard implementations
pub fn run<S, H>(stream: S, mut handler: H) -> mpsc::UnboundedSender<Bytes>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    H: Handler + Send + 'static,
{
    let (tx, mut rx) = mpsc::unbounded_channel::<Bytes>();
    let (mut rd, mut wr) = io::split(stream);

    let rc = CancellationToken::new();
    let wc = rc.clone();
    {
        tokio::spawn(async move {
            loop {
                select! {
                    result = process_handler(&mut rd, &mut handler) => {
                        match result {
                            Err(Error::UnexpectedEof) | Err(Error::IO(_)) => break,
                            Err(err) => {
                                warn!("{}", err);
                                break;
                            }
                            Ok(_) => (),
                        }
                    },
                    _ = rc.cancelled() => break,
                }
            }

            rc.cancel();
            // 显式通知处理器清空在途请求表，确保断流后所有读写等待方立即返回错误。
            handler.close();
            debug!("read half of sftp stream ended");
        });
    }

    tokio::spawn(async move {
        loop {
            select! {
                Some(data) = rx.recv() => {
                    if data.is_empty() {
                        let _ = wr.shutdown().await;
                        break;
                    }

                    if let Err(err) = wr.write_all(&data[..]).await {
                        warn!("sftp write error: {}", err);
                        break;
                    }
                },
                _ = wc.cancelled() => break,
            }
        }

        wc.cancel();
        debug!("write half of sftp stream ended");
    });

    tx
}
