use crate::model::{
    is_localhost_name, now, Config, LogEntry, NetworkInfo, ServiceStatus, LOG_PATH, SERVICE_CONFIG,
    SERVICE_DIR, STATUS_PATH,
};
use bytes::Bytes;
use hickory_proto::{
    op::{Message, MessageType, OpCode, ResponseCode},
    rr::{
        rdata::{A, AAAA},
        DNSClass, RData, Record, RecordType,
    },
};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::Incoming, header, service::service_fn, HeaderMap, Request, Response, StatusCode,
};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
use std::{
    convert::Infallible,
    fs::{self, OpenOptions},
    io::Write,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream, UdpSocket},
    sync::{watch, Semaphore},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tokio_rustls::TlsAcceptor;

const DNS_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_QUERY: usize = 4096;
const LEAF_RENEW_AFTER: u64 = 300 * 24 * 60 * 60;
type Body = UnsyncBoxBody<Bytes, hyper::Error>;
type HttpClient = Client<HttpConnector, Incoming>;

#[derive(Default)]
struct Counters {
    dns: AtomicU64,
    proxy: AtomicU64,
}

struct DnsContext {
    config: Config,
    ip: Ipv4Addr,
    mask: Ipv4Addr,
    upstream: SocketAddr,
    counters: Arc<Counters>,
    slots: Arc<Semaphore>,
}

struct ProxyContext {
    config: Config,
    lan_subnet: Option<(Ipv4Addr, Ipv4Addr)>,
    local_ports_active: bool,
    counters: Arc<Counters>,
    slots: Arc<Semaphore>,
    client: HttpClient,
    stopped: watch::Receiver<()>,
}

impl ProxyContext {
    fn new(
        config: &Config,
        lan_subnet: Option<(Ipv4Addr, Ipv4Addr)>,
        counters: Arc<Counters>,
        stopped: watch::Receiver<()>,
    ) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_connect_timeout(Some(Duration::from_secs(5)));
        Self {
            config: config.clone(),
            lan_subnet,
            local_ports_active: !config.local_hostnames().is_empty(),
            counters,
            slots: Arc::new(Semaphore::new(128)),
            stopped,
            client: Client::builder(TokioExecutor::new())
                .pool_timer(TokioTimer::new())
                .pool_idle_timeout(Duration::from_secs(30))
                .build(connector),
        }
    }
}

#[derive(Clone)]
enum TcpService {
    Dns(Arc<DnsContext>),
    Http(Arc<ProxyContext>, Option<TlsAcceptor>),
}

pub fn run() -> Result<(), String> {
    let config: Config =
        serde_json::from_slice(&fs::read(SERVICE_CONFIG).map_err(|e| e.to_string())?)
            .map_err(|e| format!("配置无法读取：{e}"))?;
    config.validate()?;
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(serve(config))
}

async fn serve(config: Config) -> Result<(), String> {
    let counters = Arc::new(Counters::default());
    let local_names = config.local_hostnames();
    let lan_enabled = config.lan_enabled();
    let mut status = ServiceStatus {
        running: false,
        version: Some(env!("CARGO_PKG_VERSION").into()),
        pid: Some(std::process::id()),
        ip: None,
        interface_name: None,
        started_at: Some(now()),
        updated_at: Some(now()),
        dns_queries: 0,
        proxy_requests: 0,
        last_error: None,
        local_running: false,
        local_error: None,
        lan_running: false,
    };
    let mut lan_tasks = Vec::new();
    let mut lan_stop = None;
    let mut local_tasks: Vec<JoinHandle<Result<(), String>>> = Vec::new();
    let mut local_stop = None;
    let mut local_started_at = 0;
    let mut active = String::new();
    let mut tick = tokio::time::interval(Duration::from_secs(3));
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| e.to_string())?;
    log("info", "后台服务已启动");
    loop {
        tokio::select! {
            _ = tick.tick() => {},
            _ = terminate.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
        if !local_names.is_empty()
            && (local_tasks.is_empty()
                || local_tasks.iter().any(JoinHandle::is_finished)
                || now().saturating_sub(local_started_at) >= LEAF_RENEW_AFTER)
        {
            stop_listeners(&mut local_tasks, &mut local_stop).await;
            let (stop_sender, stop_receiver) = watch::channel(());
            let outcome =
                start_local_listeners(&config, &local_names, counters.clone(), stop_receiver).await;
            status.local_running = outcome.is_ok();
            match outcome {
                Ok(tasks) => {
                    local_tasks = tasks;
                    local_stop = Some(stop_sender);
                    local_started_at = now();
                    status.local_error = None;
                    log(
                        "info",
                        &format!(
                            "本机代理已监听 HTTP {}、HTTPS {}",
                            config.local_http_port, config.local_https_port
                        ),
                    );
                }
                Err(error) => set_listener_error(&mut status.local_error, error),
            }
        }
        if lan_enabled {
            let network = crate::platform::detect_network(&config);
            let next = network
                .as_ref()
                .ok()
                .map(|n| format!("{}:{}:{}", n.interface_name, n.ip, n.netmask));
            if next.as_ref().is_some_and(|n| n != &active)
                || next.is_none()
                || lan_tasks.iter().any(JoinHandle::is_finished)
                || lan_tasks.is_empty()
            {
                stop_listeners(&mut lan_tasks, &mut lan_stop).await;
                status.lan_running = false;
                active.clear();
                match network {
                    Ok(network) => {
                        status.ip = Some(network.ip.clone());
                        status.interface_name = Some(network.interface_name.clone());
                        let (stop_sender, stop_receiver) = watch::channel(());
                        match start_lan_listeners(
                            &config,
                            &network,
                            counters.clone(),
                            stop_receiver,
                        )
                        .await
                        {
                            Ok(tasks) => {
                                active = next.unwrap_or_default();
                                lan_tasks = tasks;
                                lan_stop = Some(stop_sender);
                                status.lan_running = true;
                                status.last_error = None;
                                log(
                                    "info",
                                    &format!(
                                        "DNS 已监听 {}:53，泛域名指向 {}{}",
                                        network.ip,
                                        network.ip,
                                        if config.proxy_enabled {
                                            "；HTTP 代理已监听 80 端口"
                                        } else {
                                            ""
                                        }
                                    ),
                                );
                            }
                            Err(error) => set_listener_error(&mut status.last_error, error),
                        }
                    }
                    Err(error) => {
                        status.ip = None;
                        status.interface_name = None;
                        set_listener_error(&mut status.last_error, error);
                    }
                }
            }
        }
        status.running = status.local_running || status.lan_running;
        status.updated_at = Some(now());
        status.dns_queries = counters.dns.load(Ordering::Relaxed);
        status.proxy_requests = counters.proxy.load(Ordering::Relaxed);
        write_status(&status)?;
    }
    stop_listeners(&mut local_tasks, &mut local_stop).await;
    stop_listeners(&mut lan_tasks, &mut lan_stop).await;
    status.running = false;
    status.local_running = false;
    status.lan_running = false;
    status.updated_at = Some(now());
    write_status(&status)?;
    log("info", "后台服务已停止");
    Ok(())
}

fn set_listener_error(status_error: &mut Option<String>, error: String) {
    if status_error.as_ref() != Some(&error) {
        log("error", &error);
    }
    *status_error = Some(error);
}

async fn stop_listeners(
    tasks: &mut Vec<JoinHandle<Result<(), String>>>,
    stop: &mut Option<watch::Sender<()>>,
) {
    drop(stop.take());
    for task in tasks.iter() {
        task.abort();
    }
    for task in tasks.drain(..) {
        if let Ok(Err(error)) = task.await {
            log("error", &error);
        }
    }
}

async fn start_lan_listeners(
    config: &Config,
    network: &NetworkInfo,
    counters: Arc<Counters>,
    stopped: watch::Receiver<()>,
) -> Result<Vec<JoinHandle<Result<(), String>>>, String> {
    let ip: Ipv4Addr = network.ip.parse().map_err(|_| "局域网 IPv4 地址无效")?;
    let mask: Ipv4Addr = network.netmask.parse().map_err(|_| "局域网子网掩码无效")?;
    let upstream_ip: Ipv4Addr = config
        .upstream_dns
        .parse()
        .map_err(|_| "上游 DNS 地址无效")?;
    let local_addresses =
        if_addrs::get_if_addrs().map_err(|e| format!("无法检查本机网络地址：{e}"))?;
    if upstream_ip == ip
        || upstream_ip.is_loopback()
        || local_addresses
            .iter()
            .any(|interface| interface.ip() == IpAddr::V4(upstream_ip))
    {
        return Err("上游 DNS 不能指向本机，避免循环解析".into());
    }
    let proxy = config.proxy_enabled.then(|| {
        Arc::new(ProxyContext::new(
            config,
            Some((ip, mask)),
            counters.clone(),
            stopped,
        ))
    });
    let context = Arc::new(DnsContext {
        config: config.clone(),
        ip,
        mask,
        upstream: SocketAddr::new(upstream_ip.into(), 53),
        counters,
        slots: Arc::new(Semaphore::new(128)),
    });
    // Bind everything before spawning so a busy port cannot leave a half-running service.
    let mut sockets = Vec::new();
    for address in [Ipv4Addr::LOCALHOST, ip] {
        let udp = UdpSocket::bind((address, 53))
            .await
            .map_err(|e| format!("无法监听 {address}:53 UDP（端口可能已被占用）：{e}"))?;
        let tcp = TcpListener::bind((address, 53))
            .await
            .map_err(|e| format!("无法监听 {address}:53 TCP（端口可能已被占用）：{e}"))?;
        let http = if config.proxy_enabled {
            Some(
                TcpListener::bind((address, 80))
                    .await
                    .map_err(|e| format!("无法监听 {address}:80（端口可能已被占用）：{e}"))?,
            )
        } else {
            None
        };
        sockets.push((udp, tcp, http));
    }
    let mut tasks = Vec::new();
    if let Some(task) = crate::mdns::register(&config.bonjour_hostnames()?, network).await? {
        tasks.push(task);
    }
    for (udp, tcp, http) in sockets {
        tasks.push(tokio::spawn(udp_server(udp, context.clone())));
        tasks.push(tokio::spawn(tcp_server(
            tcp,
            TcpService::Dns(context.clone()),
        )));
        if let (Some(http), Some(proxy)) = (http, &proxy) {
            tasks.push(tokio::spawn(tcp_server(
                http,
                TcpService::Http(proxy.clone(), None),
            )));
        }
    }
    Ok(tasks)
}

async fn start_local_listeners(
    config: &Config,
    names: &[String],
    counters: Arc<Counters>,
    stopped: watch::Receiver<()>,
) -> Result<Vec<JoinHandle<Result<(), String>>>, String> {
    let mut listeners = Vec::new();
    for (port, secure) in [
        (config.local_http_port, false),
        (config.local_https_port, true),
    ] {
        for ip in [
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            let address = SocketAddr::new(ip, port);
            let listener = TcpListener::bind(address)
                .await
                .map_err(|e| format!("无法监听本机代理 {address}（端口可能已被占用）：{e}"))?;
            listeners.push((listener, secure));
        }
    }
    let tls = crate::local_tls::acceptor(&Path::new(SERVICE_DIR).join("tls"), names)?;
    let context = Arc::new(ProxyContext::new(config, None, counters, stopped));
    Ok(listeners
        .into_iter()
        .map(|(listener, secure)| {
            tokio::spawn(tcp_server(
                listener,
                TcpService::Http(context.clone(), secure.then(|| tls.clone())),
            ))
        })
        .collect())
}

fn allowed(peer: IpAddr, local: Ipv4Addr, mask: Ipv4Addr) -> bool {
    match peer {
        IpAddr::V4(ip) => {
            ip.is_loopback()
                || (u32::from(ip) & u32::from(mask)) == (u32::from(local) & u32::from(mask))
        }
        IpAddr::V6(_) => false,
    }
}

async fn udp_server(socket: UdpSocket, context: Arc<DnsContext>) -> Result<(), String> {
    let socket = Arc::new(socket);
    let mut buffer = [0u8; MAX_QUERY + 1];
    let mut requests = JoinSet::new();
    loop {
        tokio::select! {
            received = socket.recv_from(&mut buffer) => {
                let (length, peer) = received.map_err(|e| e.to_string())?;
                if length > MAX_QUERY || !allowed(peer.ip(), context.ip, context.mask) { continue; }
                let Ok(permit) = context.slots.clone().try_acquire_owned() else { continue; };
                let packet = buffer[..length].to_vec();
                let context = context.clone();
                let socket = socket.clone();
                requests.spawn(async move {
                    let _permit = permit;
                    if let Some(reply) = dns_reply(&packet, &context, false).await {
                        let _ = socket.send_to(&reply, peer).await;
                    }
                });
            }
            _ = requests.join_next(), if !requests.is_empty() => {},
        }
    }
}

async fn tcp_server(listener: TcpListener, service: TcpService) -> Result<(), String> {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, peer) = accepted.map_err(|e| e.to_string())?;
                let (allowed_peer, slots) = match &service {
                    TcpService::Dns(context) => {
                        (allowed(peer.ip(), context.ip, context.mask), &context.slots)
                    }
                    TcpService::Http(context, _) => {
                        let allowed_peer = match context.lan_subnet {
                            Some((ip, mask)) => allowed(peer.ip(), ip, mask),
                            None => peer.ip().is_loopback(),
                        };
                        (allowed_peer, &context.slots)
                    }
                };
                if !allowed_peer { continue; }
                let Ok(permit) = slots.clone().try_acquire_owned() else { continue; };
                let service = service.clone();
                connections.spawn(async move {
                    let _permit = permit;
                    match service {
                        TcpService::Dns(context) => {
                            let _ = tcp_dns(stream, context).await;
                        }
                        TcpService::Http(context, None) => {
                            serve_http(stream, context, peer, false).await;
                        }
                        TcpService::Http(context, Some(tls)) => {
                            if let Ok(Ok(stream)) = timeout(Duration::from_secs(10), tls.accept(stream)).await {
                                serve_http(stream, context, peer, true).await;
                            }
                        }
                    }
                });
            }
            _ = connections.join_next(), if !connections.is_empty() => {},
        }
    }
}

async fn serve_http(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    context: Arc<ProxyContext>,
    peer: SocketAddr,
    secure: bool,
) {
    let service = service_fn(move |request| proxy(request, context.clone(), peer, secure));
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(15))
        .max_buf_size(32 * 1024)
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades()
        .await;
}

async fn tcp_dns(mut stream: TcpStream, context: Arc<DnsContext>) -> Result<(), std::io::Error> {
    loop {
        let length = timeout(Duration::from_secs(10), stream.read_u16()).await?? as usize;
        if !(12..=MAX_QUERY).contains(&length) {
            return Ok(());
        }
        let mut packet = vec![0; length];
        timeout(Duration::from_secs(10), stream.read_exact(&mut packet)).await??;
        let Some(reply) = dns_reply(&packet, &context, true).await else {
            return Ok(());
        };
        timeout(Duration::from_secs(10), async {
            stream.write_u16(reply.len() as u16).await?;
            stream.write_all(&reply).await
        })
        .await??;
    }
}

fn base_reply(request: &Message, code: ResponseCode) -> Message {
    let mut response = Message::new();
    response
        .set_id(request.id())
        .set_message_type(MessageType::Response)
        .set_op_code(request.op_code())
        .set_recursion_desired(request.recursion_desired())
        .set_recursion_available(true)
        .set_response_code(code);
    response.add_queries(request.queries().iter().cloned());
    response
}

fn local_reply(request: &Message, config: &Config, ip: Ipv4Addr) -> Option<Message> {
    if request.op_code() != OpCode::Query {
        return Some(base_reply(request, ResponseCode::NotImp));
    }
    if request.queries().len() != 1 {
        return Some(base_reply(request, ResponseCode::FormErr));
    }
    let query = &request.queries()[0];
    if query.query_class() != DNSClass::IN {
        return Some(base_reply(request, ResponseCode::Refused));
    }
    let name = query
        .name()
        .to_utf8()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let localhost = is_localhost_name(&name);
    if localhost || config.resolves_hostname(&name) {
        let mut response = base_reply(request, ResponseCode::NoError);
        response.set_authoritative(true);
        let answer = match query.query_type() {
            RecordType::A => Some(RData::A(A(if localhost {
                Ipv4Addr::LOCALHOST
            } else {
                ip
            }))),
            RecordType::AAAA if localhost => Some(RData::AAAA(AAAA(Ipv6Addr::LOCALHOST))),
            _ => None,
        };
        if let Some(answer) = answer {
            response.add_answer(Record::from_rdata(query.name().clone(), config.ttl, answer));
        }
        return Some(response);
    }
    // RFC 8375 requires home.arpa names to stay inside the home network.
    if name == "home.arpa" || name.ends_with(".home.arpa") {
        return Some(base_reply(request, ResponseCode::NXDomain));
    }
    None
}

async fn dns_reply(packet: &[u8], context: &DnsContext, tcp: bool) -> Option<Vec<u8>> {
    let request = Message::from_vec(packet).ok()?;
    if request.message_type() != MessageType::Query {
        return None;
    }
    context.counters.dns.fetch_add(1, Ordering::Relaxed);
    let mut response = if let Some(response) = local_reply(&request, &context.config, context.ip) {
        response
    } else {
        match timeout(
            DNS_TIMEOUT,
            forward_dns(packet, &request, context.upstream, tcp),
        )
        .await
        {
            Ok(Ok(response)) => response,
            _ => base_reply(&request, ResponseCode::ServFail),
        }
    };
    let wire = response.to_vec().ok()?;
    if !tcp && wire.len() > usize::from(request.max_payload().min(4096)) {
        response = base_reply(&request, response.response_code());
        response.set_truncated(true);
        response.to_vec().ok()
    } else {
        Some(wire)
    }
}

async fn forward_dns(
    packet: &[u8],
    request: &Message,
    upstream: SocketAddr,
    tcp: bool,
) -> Result<Message, String> {
    let reply = if tcp {
        let mut stream = TcpStream::connect(upstream)
            .await
            .map_err(|e| e.to_string())?;
        stream
            .write_u16(packet.len() as u16)
            .await
            .map_err(|e| e.to_string())?;
        stream.write_all(packet).await.map_err(|e| e.to_string())?;
        let length = stream.read_u16().await.map_err(|e| e.to_string())? as usize;
        if length < 12 {
            return Err("上游 DNS 响应过短".into());
        }
        let mut bytes = vec![0; length];
        stream
            .read_exact(&mut bytes)
            .await
            .map_err(|e| e.to_string())?;
        bytes
    } else {
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            .await
            .map_err(|e| e.to_string())?;
        socket.connect(upstream).await.map_err(|e| e.to_string())?;
        socket.send(packet).await.map_err(|e| e.to_string())?;
        let mut bytes = vec![0; u16::MAX as usize];
        let length = socket.recv(&mut bytes).await.map_err(|e| e.to_string())?;
        bytes.truncate(length);
        bytes
    };
    let response = Message::from_vec(&reply).map_err(|e| e.to_string())?;
    if response.message_type() != MessageType::Response
        || response.id() != request.id()
        || response.op_code() != request.op_code()
        || response.queries() != request.queries()
    {
        return Err("上游 DNS 响应不匹配".into());
    }
    Ok(response)
}

fn exact_route_port(name: &str, config: &Config) -> Option<u16> {
    config
        .routes
        .iter()
        .find(|r| r.enabled && r.subdomain != "*" && r.effective_hostname(&config.domain) == name)
        .map(|r| r.port)
}

fn route_port(host: &str, config: &Config) -> Option<u16> {
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    exact_route_port(&name, config).or_else(|| {
        name.strip_suffix(&format!(".{}", config.domain))
            .filter(|subdomain| !subdomain.is_empty())?;
        config
            .routes
            .iter()
            .find(|r| r.enabled && r.subdomain == "*")
            .map(|r| r.port)
    })
}

fn strip_hop_headers(headers: &mut HeaderMap) {
    let named: Vec<String> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|name| name.trim().to_owned())
        .collect();
    for name in named {
        headers.remove(name.as_str());
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
}

fn text_response(status: StatusCode, text: &'static str) -> Response<Body> {
    let body = Full::new(Bytes::from_static(text.as_bytes()))
        .map_err(|never| match never {})
        .boxed_unsync();
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

async fn proxy(
    mut request: Request<Incoming>,
    context: Arc<ProxyContext>,
    peer: SocketAddr,
    secure: bool,
) -> Result<Response<Body>, Infallible> {
    context.counters.proxy.fetch_add(1, Ordering::Relaxed);
    if request.method() == hyper::Method::CONNECT {
        return Ok(text_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "LanDNS 不支持 CONNECT 隧道",
        ));
    }
    let original_host = request.headers().get(header::HOST).cloned();
    let local = context.lan_subnet.is_none();
    let ingress_port = if secure {
        context.config.local_https_port
    } else if local {
        context.config.local_http_port
    } else {
        80
    };
    let target = original_host
        .as_ref()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<hyper::http::uri::Authority>().ok())
        .and_then(|authority| {
            let host = authority.host().trim_end_matches('.').to_ascii_lowercase();
            if local != is_localhost_name(&host)
                || (local
                    && authority.as_str().contains(':')
                    && authority.port_u16() != Some(ingress_port))
            {
                return None;
            }
            let port = if local {
                exact_route_port(&host, &context.config)
            } else {
                route_port(&host, &context.config)
            }?;
            Some((host, port))
        });
    let Some((host, port)) = target else {
        return Ok(text_response(
            StatusCode::NOT_FOUND,
            "LanDNS：此域名尚未配置代理规则，请在应用中添加。",
        ));
    };
    if matches!(port, 0 | 53 | 80)
        || (context.local_ports_active
            && (port == context.config.local_http_port || port == context.config.local_https_port))
    {
        return Ok(text_response(
            StatusCode::BAD_GATEWAY,
            "LanDNS：目标端口会造成服务回环",
        ));
    }
    let websocket = request
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"))
        && request
            .headers()
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .any(|v| {
                v.split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
            });
    let on_client_upgrade = websocket.then(|| hyper::upgrade::on(&mut request));
    strip_hop_headers(request.headers_mut());
    let untrusted: Vec<_> = request
        .headers()
        .keys()
        .filter(|name| {
            name.as_str() == "forwarded"
                || name.as_str() == "x-real-ip"
                || name.as_str().starts_with("x-forwarded-")
        })
        .cloned()
        .collect();
    for name in untrusted {
        request.headers_mut().remove(name);
    }
    request.headers_mut().insert(
        "x-forwarded-for",
        header::HeaderValue::from_str(&peer.ip().to_string()).unwrap(),
    );
    request.headers_mut().insert(
        "x-forwarded-proto",
        header::HeaderValue::from_static(if secure { "https" } else { "http" }),
    );
    if let Some(value) = original_host {
        request.headers_mut().insert(header::HOST, value.clone());
        if local {
            request.headers_mut().insert("x-forwarded-host", value);
            request
                .headers_mut()
                .insert("x-forwarded-port", header::HeaderValue::from(ingress_port));
        } else if let Ok(value) = header::HeaderValue::from_str(&host) {
            request.headers_mut().insert("x-forwarded-host", value);
        }
    }
    if websocket {
        request.headers_mut().insert(
            header::CONNECTION,
            header::HeaderValue::from_static("upgrade"),
        );
        request.headers_mut().insert(
            header::UPGRADE,
            header::HeaderValue::from_static("websocket"),
        );
    }
    let path = request
        .uri()
        .path_and_query()
        .map_or("/", |value| value.as_str());
    let Ok(uri) = format!("http://127.0.0.1:{port}{path}").parse() else {
        return Ok(text_response(
            StatusCode::BAD_REQUEST,
            "LanDNS：请求地址无效",
        ));
    };
    *request.uri_mut() = uri;
    let mut response = match timeout(Duration::from_secs(30), context.client.request(request)).await
    {
        Ok(Ok(response)) => response,
        Ok(Err(_)) => {
            return Ok(text_response(
                StatusCode::BAD_GATEWAY,
                "LanDNS：无法连接本机应用，请确认目标端口的服务已启动。",
            ))
        }
        Err(_) => {
            return Ok(text_response(
                StatusCode::GATEWAY_TIMEOUT,
                "LanDNS：本机应用响应超时。",
            ))
        }
    };
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let Some(client_upgrade) = on_client_upgrade else {
            return Ok(text_response(
                StatusCode::BAD_GATEWAY,
                "LanDNS：上游返回了意外的协议升级",
            ));
        };
        let Ok(permit) = context.slots.clone().try_acquire_owned() else {
            return Ok(text_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "LanDNS：连接数已达上限",
            ));
        };
        let server_upgrade = hyper::upgrade::on(&mut response);
        let mut stopped = context.stopped.clone();
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {
                // Dropping the listener generation's sender also closes upgraded sockets.
                _ = stopped.changed() => {},
                _ = async {
                    if let Ok(Ok((client, server))) = timeout(Duration::from_secs(10), async {
                        Ok::<_, hyper::Error>((client_upgrade.await?, server_upgrade.await?))
                    }).await {
                        let _ = tokio::io::copy_bidirectional(
                            &mut TokioIo::new(client), &mut TokioIo::new(server),
                        ).await;
                    }
                } => {},
            }
        });
        strip_hop_headers(response.headers_mut());
        response.headers_mut().insert(
            header::CONNECTION,
            header::HeaderValue::from_static("upgrade"),
        );
        response.headers_mut().insert(
            header::UPGRADE,
            header::HeaderValue::from_static("websocket"),
        );
    } else {
        strip_hop_headers(response.headers_mut());
    }
    Ok(response.map(BodyExt::boxed_unsync))
}

fn write_status(status: &ServiceStatus) -> Result<(), String> {
    let bytes = serde_json::to_vec(status).map_err(|e| e.to_string())?;
    let temporary = format!("{STATUS_PATH}.tmp");
    fs::write(&temporary, bytes)
        .and_then(|_| fs::rename(&temporary, STATUS_PATH))
        .map_err(|e| e.to_string())
}

fn log(level: &str, message: &str) {
    if fs::metadata(LOG_PATH).is_ok_and(|m| m.len() > 512 * 1024) {
        let _ = fs::rename(LOG_PATH, format!("{LOG_PATH}.1"));
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(LOG_PATH) {
        let entry = LogEntry {
            timestamp: now(),
            level: level.into(),
            message: message.into(),
        };
        if let Ok(line) = serde_json::to_string(&entry) {
            let _ = writeln!(file, "{line}");
        }
    }
}

#[cfg(test)]
mod checks {
    use super::*;
    use crate::model::ProxyRoute;
    use hickory_proto::{op::Query, rr::Name};

    #[test]
    fn proxy_prefers_exact_routes_and_removes_connection_scoped_headers() {
        let mut config = Config::default();
        config.routes = vec![
            ProxyRoute {
                id: "fallback".into(),
                name: "Fallback".into(),
                subdomain: "*".into(),
                hostname: None,
                port: 3000,
                enabled: true,
            },
            ProxyRoute {
                id: "api".into(),
                name: "API".into(),
                subdomain: "api".into(),
                hostname: None,
                port: 8080,
                enabled: true,
            },
            ProxyRoute {
                id: "custom".into(),
                name: "Custom".into(),
                subdomain: "app".into(),
                hostname: Some("example.com".into()),
                port: 8081,
                enabled: true,
            },
        ];
        assert_eq!(route_port("API.dev.home.arpa.", &config), Some(8080));
        assert_eq!(route_port("nested.api.dev.home.arpa", &config), Some(3000));
        assert_eq!(route_port("api.notdev.home.arpa", &config), None);
        assert_eq!(route_port("dev.home.arpa", &config), None);
        assert_eq!(route_port("EXAMPLE.COM.", &config), Some(8081));
        for host in ["com", "sub.example.com", "otherexample.com"] {
            assert_eq!(route_port(host, &config), None, "{host}");
        }
        config.routes[2].hostname = Some("custom.dev.home.arpa".into());
        assert_eq!(route_port("custom.dev.home.arpa", &config), Some(8081));
        assert_eq!(
            route_port("child.custom.dev.home.arpa", &config),
            Some(3000)
        );
        config.routes[2].hostname = Some("dev.home.arpa".into());
        assert_eq!(route_port("dev.home.arpa", &config), Some(8081));
        config.routes[2].enabled = false;
        assert_eq!(route_port("dev.home.arpa", &config), None);
        config.routes[1].enabled = false;
        assert_eq!(route_port("api.dev.home.arpa", &config), Some(3000));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONNECTION,
            header::HeaderValue::from_static("keep-alive, x-private"),
        );
        headers.insert("x-private", header::HeaderValue::from_static("secret"));
        headers.insert(
            header::HOST,
            header::HeaderValue::from_static("api.dev.home.arpa:80"),
        );
        strip_hop_headers(&mut headers);
        assert!(!headers.contains_key(header::CONNECTION));
        assert!(!headers.contains_key("x-private"));
        assert_eq!(headers[header::HOST], "api.dev.home.arpa:80");
    }

    #[test]
    fn local_dns_preserves_zone_boundaries_and_never_leaks_home_arpa() {
        let mut config = Config::default();
        config.routes.push(ProxyRoute {
            id: "custom".into(),
            name: "Custom".into(),
            subdomain: "app".into(),
            hostname: Some("example.com".into()),
            port: 8080,
            enabled: true,
        });
        let ip = Ipv4Addr::new(192, 168, 1, 42);
        for (name, kind, expected) in [
            ("a.dev.home.arpa.", RecordType::A, Some(1)),
            ("nested.a.dev.home.arpa.", RecordType::A, Some(1)),
            ("dev.home.arpa.", RecordType::AAAA, Some(0)),
            ("notdev.home.arpa.", RecordType::A, Some(0)),
            ("EXAMPLE.COM.", RecordType::A, Some(1)),
            ("example.com.", RecordType::AAAA, Some(0)),
            ("com.", RecordType::A, None),
            ("sub.example.com.", RecordType::A, None),
            ("otherexample.com.", RecordType::A, None),
        ] {
            let mut query = Message::new();
            query.add_query(Query::query(Name::from_ascii(name).unwrap(), kind));
            let response = local_reply(&query, &config, ip);
            assert_eq!(response.map(|r| r.answers().len()), expected);
        }
        config.routes[0].enabled = false;
        let mut query = Message::new();
        query.add_query(Query::query(
            Name::from_ascii("example.com.").unwrap(),
            RecordType::A,
        ));
        assert!(local_reply(&query, &config, ip).is_none());
        assert!(allowed(
            "192.168.1.8".parse().unwrap(),
            ip,
            "255.255.255.0".parse().unwrap()
        ));
        assert!(!allowed(
            "192.168.2.8".parse().unwrap(),
            ip,
            "255.255.255.0".parse().unwrap()
        ));
    }
}
