use tauri::{AppHandle, State};

use super::{ensure_vault_unlocked, AppResult, AppState};
use crate::remote::{ForwardInfo, LatencyProbeResult, TelemetryJobInfo};

#[tauri::command]
pub async fn connection_list(
    state: State<'_, AppState>,
) -> AppResult<Vec<crate::remote::ConnectionInfo>> {
    ensure_vault_unlocked(&state)?;
    Ok(state.remote.connection_list().await)
}

#[tauri::command]
pub async fn latency_probe(
    state: State<'_, AppState>,
    connection_id: String,
    samples: Option<u8>,
) -> AppResult<LatencyProbeResult> {
    ensure_vault_unlocked(&state)?;
    state.remote.probe_latency(&connection_id, samples).await
}

#[tauri::command]
pub async fn telemetry_start(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
    interval_ms: u64,
) -> AppResult<TelemetryJobInfo> {
    ensure_vault_unlocked(&state)?;
    state
        .remote
        .telemetry_start(&app, connection_id, session_id, interval_ms)
        .await
}

#[tauri::command]
pub async fn telemetry_stop(state: State<'_, AppState>, job_id: String) -> AppResult<()> {
    ensure_vault_unlocked(&state)?;
    state.remote.telemetry_stop(&job_id).await
}

#[tauri::command]
pub async fn forward_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    forward_id: String,
) -> AppResult<()> {
    let ticket = state.config_mutations.ticket();
    let _operation_guard = state.tunnel_operation.lock().await;
    ensure_vault_unlocked(&state)?;
    if let Some(tunnel_id) = state
        .remote
        .forward_list()
        .await
        .iter()
        .find(|forward| forward.forward_id == forward_id)
        .and_then(|forward| forward.tunnel_id.clone())
    {
        let _mutation_guard = state.config_mutations.lock(ticket).await?;
        let snapshot =
            super::with_store(&state, |store| store.set_tunnel_enabled(&tunnel_id, false))?;
        crate::events::emit(&app, crate::events::CONFIG_CHANGED, snapshot);
    }
    state.remote.forward_stop(&app, &forward_id).await
}

#[tauri::command]
pub async fn forward_list(state: State<'_, AppState>) -> AppResult<Vec<ForwardInfo>> {
    ensure_vault_unlocked(&state)?;
    Ok(state.remote.forward_list().await)
}
