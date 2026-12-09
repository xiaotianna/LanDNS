#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;
mod local_tls;
mod local_trust;
mod mdns;
mod model;
mod ngrok;
mod platform;
mod proxy_bypass;
mod tray;

use hickory_proto::{
    op::{Message, MessageType, Query},
    rr::{Name, RData, RecordType},
};
use model::{is_localhost_name, Config, DiagnosticResult, Snapshot};
use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream, UdpSocket},
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Operations(tokio::sync::Mutex<()>);

#[tauri::command]
async fn get_snapshot(app: tauri::AppHandle) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || platform::snapshot(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_config(
    app: tauri::AppHandle,
    state: tauri::State<'_, Operations>,
    config: Config,
) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        config.validate()?;
        if platform::service_loaded() {
            platform::install_service(&app, config)
        } else {
            platform::save_config(&app, config)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_service(
    app: tauri::AppHandle,
    state: tauri::State<'_, Operations>,
    config: Config,
) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(move || platform::install_service(&app, config))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn stop_service(state: tauri::State<'_, Operations>) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(platform::stop_service)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn uninstall_service(state: tauri::State<'_, Operations>) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(|| {
        if let Some(der) = local_trust::published_certificate()? {
            local_trust::remove_trust(&der)?;
        }
        platform::uninstall_service()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn trust_local_certificate(state: tauri::State<'_, Operations>) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(local_trust::trust)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_local_certificate(state: tauri::State<'_, Operations>) -> Result<(), String> {
    let _guard = state.0.lock().await;
    tauri::async_runtime::spawn_blocking(local_trust::open_certificate)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn diagnose(app: tauri::AppHandle, hostname: String) -> Result<DiagnosticResult, String> {
    let start = Instant::now();
    if is_localhost_name(&hostname) {
        return tauri::async_runtime::spawn_blocking(move || {
            let snapshot = platform::snapshot(&app)?;
            if !snapshot.config.local_hostnames().contains(&hostname) {
                return Err("请输入已启用的 .localhost 项目域名。".into());
            }
            let ports = [
                snapshot.config.local_http_port,
                snapshot.config.local_https_port,
            ];
            let ok = snapshot.service.local_running
                && ports.iter().all(|&port| {
                    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
                    TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_ok()
                });
            let message = if ok {
                format!(
                    "本机 HTTP {} 和 HTTPS {} 入口均可连接。",
                    ports[0], ports[1]
                )
            } else {
                snapshot
                    .service
                    .local_error
                    .unwrap_or_else(|| "本机入口未就绪，请确认服务已启动。".into())
            };
            Ok(DiagnosticResult {
                hostname,
                expected_ip: None,
                resolved_ip: None,
                elapsed_ms: start.elapsed().as_millis() as u64,
                ok,
                message,
            })
        })
        .await
        .map_err(|error| error.to_string())?;
    }
    let query_name = hostname.clone();
    let (expected_ip, answer) = tauri::async_runtime::spawn_blocking(move || {
        let config = platform::load_config(&app)?;
        if !model::valid_dns_name(&query_name) || !config.resolves_hostname(&query_name) {
            return Err("请输入已配置的项目域名或默认网址后缀下的主机名。".into());
        }
        let expected_ip = platform::detect_network(&config).ok().map(|n| n.ip);
        Ok::<_, String>((expected_ip, query_local_dns(&query_name)))
    })
    .await
    .map_err(|e| e.to_string())??;
    let (mut resolved_ip, mut message) = match answer {
        Ok(ip) => (Some(ip), String::new()),
        Err(error) => (
            None,
            format!("DNS 查询失败：{error}。请确认服务已启动且 53 端口未被占用。"),
        ),
    };
    let mut ok = false;
    if expected_ip.is_some() && resolved_ip == expected_ip {
        let system = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::lookup_host((hostname.as_str(), 80)),
        )
        .await;
        resolved_ip = match system {
            Ok(Ok(addresses)) => {
                let addresses: Vec<_> = addresses
                    .filter(|address| address.is_ipv4())
                    .map(|address| address.ip().to_string())
                    .collect();
                addresses
                    .iter()
                    .find(|ip| Some(*ip) == expected_ip.as_ref())
                    .cloned()
                    .or_else(|| addresses.into_iter().next())
            }
            _ => None,
        };
        ok = resolved_ip == expected_ip;
        message = if ok {
            "本机 DNS 和系统解析均正常。请打开网址验证项目，并在另一台设备上确认网络接入。".into()
        } else if hostname.ends_with(".local") {
            "DNS 服务应答正常，但系统未正确解析 .local 域名。请检查 Bonjour 注册日志和本地网络访问权限。".into()
        } else {
            "DNS 服务应答正常，但系统解析失败或地址不一致。请检查系统 DNS 设置后重试。".into()
        };
    } else if message.is_empty() {
        message = "DNS 返回地址与当前网络不一致，请检查服务状态后重试。".into();
    }
    Ok(DiagnosticResult {
        hostname,
        expected_ip,
        resolved_ip,
        elapsed_ms: start.elapsed().as_millis() as u64,
        ok,
        message,
    })
}

fn query_local_dns(hostname: &str) -> Result<String, String> {
    let socket = UdpSocket::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    socket.connect("127.0.0.1:53").map_err(|e| e.to_string())?;
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let name = Name::from_ascii(hostname).map_err(|e| e.to_string())?;
    let mut query = Message::new();
    query
        .set_id(socket.local_addr().map_err(|e| e.to_string())?.port())
        .set_recursion_desired(true)
        .add_query(Query::query(name, RecordType::A));
    socket
        .send(&query.to_vec().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let mut bytes = [0_u8; 4096];
    let size = socket.recv(&mut bytes).map_err(|e| e.to_string())?;
    let response = Message::from_vec(&bytes[..size]).map_err(|e| e.to_string())?;
    if response.id() != query.id()
        || response.message_type() != MessageType::Response
        || response.queries() != query.queries()
    {
        return Err("收到不匹配的 DNS 响应".into());
    }
    response
        .answers()
        .iter()
        .find_map(|r| match r.data() {
            RData::A(ip) => Some(ip.0.to_string()),
            _ => None,
        })
        .ok_or_else(|| format!("未收到 A 记录（{}）", response.response_code()))
}

pub(crate) fn open_configured_url(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|_| "地址格式无效。")?;
    let config = platform::load_config(app)?;
    let host = parsed.host_str().unwrap_or_default();
    let port = parsed.port_or_known_default();
    let lan_url = config.resolves_hostname(host) && parsed.scheme() == "http" && port == Some(80);
    let local_url = is_localhost_name(host)
        && (parsed.scheme() == "http" && port == Some(config.local_http_port)
            || parsed.scheme() == "https" && port == Some(config.local_https_port))
        && config.local_hostnames().iter().any(|name| name == host);
    let docs = ["support.apple.com", "v2.tauri.app"].contains(&host);
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || !(lan_url || local_url || docs && parsed.scheme() == "https" && port == Some(443))
    {
        return Err("仅允许打开已配置的项目网址或官方帮助页面。".into());
    }
    let status = Command::new("/usr/bin/open")
        .arg(parsed.as_str())
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("无法打开浏览器，请检查默认浏览器设置。".into())
    }
}

#[tauri::command]
fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    open_configured_url(&app, &url)
}

#[tauri::command]
async fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

#[tauri::command]
fn updater_available() -> bool {
    if cfg!(debug_assertions) {
        return false;
    }
    let Ok(executable) = std::env::current_exe() else {
        return false;
    };
    let Some(directory) = executable.parent() else {
        return false;
    };
    directory.ends_with("Contents/MacOS")
        && directory
            .parent()
            .and_then(std::path::Path::parent)
            .is_some_and(|bundle| {
                bundle
                    .extension()
                    .is_some_and(|extension| extension == "app")
            })
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--prepare-local-tls") {
        let result = std::env::args_os()
            .nth(2)
            .ok_or_else(|| "缺少本机证书目录。".to_string())
            .and_then(|dir| local_tls::ensure_ca(Path::new(&dir)));
        if let Err(error) = result {
            eprintln!("LanDNS: {error}");
            std::process::exit(1);
        }
        return;
    }
    if let Some(command @ ("--sync-proxy-bypass" | "--clear-proxy-bypass")) =
        std::env::args().nth(1).as_deref()
    {
        if let Err(error) = proxy_bypass::sync(command == "--clear-proxy-bypass") {
            eprintln!("LanDNS: {error}");
            std::process::exit(1);
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--service") {
        if let Err(error) = engine::run() {
            eprintln!("LanDNS: {error}");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            if updater_available() {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            if let Err(error) = tray::install(app.handle()) {
                eprintln!("LanDNS: 菜单栏图标不可用：{error}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                tray::conceal(window);
            }
        })
        .manage(Operations::default())
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            save_config,
            start_service,
            stop_service,
            uninstall_service,
            trust_local_certificate,
            open_local_certificate,
            diagnose,
            open_url,
            restart_app,
            updater_available,
            ngrok::ngrok_status,
            ngrok::ngrok_save,
            ngrok::ngrok_start,
            ngrok::ngrok_stop,
            ngrok::ngrok_set_authtoken,
            ngrok::open_ngrok_url
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 LanDNS 桌面应用")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. }
                if code != Some(tauri::RESTART_EXIT_CODE) =>
            {
                api.prevent_exit();
                tray::conceal_main(app);
            }
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => tray::reveal(app),
            _ => {}
        });
}
