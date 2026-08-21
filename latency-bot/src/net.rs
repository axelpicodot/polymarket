use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName, ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::WebSocketStream;
use url::Url;

pub type Ws = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

fn ca_bundle_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for var in ["SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"] {
        if let Ok(v) = std::env::var(var) {
            if !v.is_empty() {
                out.push(PathBuf::from(v));
            }
        }
    }
    // Managed-sandbox MITM proxy bundle, if present.
    let ccr = PathBuf::from("/root/.ccr/ca-bundle.crt");
    if ccr.exists() {
        out.push(ccr);
    }
    out.sort();
    out.dedup();
    out
}

fn root_store() -> RootCertStore {
    let mut store = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect(),
    };
    for path in ca_bundle_candidates() {
        if let Ok(data) = std::fs::read(&path) {
            let mut rd = std::io::BufReader::new(&data[..]);
            for cert in rustls_pemfile::certs(&mut rd).flatten() {
                let _ = store.add(cert);
            }
        }
    }
    store
}

fn tls_connector() -> TlsConnector {
    let cfg = ClientConfig::builder()
        .with_root_certificates(root_store())
        .with_no_client_auth();
    TlsConnector::from(Arc::new(cfg))
}

struct ProxyTarget {
    host: String,
    port: u16,
    basic_auth: Option<String>,
}

fn https_proxy() -> Option<ProxyTarget> {
    let raw = std::env::var("HTTPS_PROXY")
        .or_else(|_| std::env::var("https_proxy"))
        .ok()
        .filter(|s| !s.is_empty())?;
    let url = Url::parse(&raw).ok()?;
    let host = url.host_str()?.to_string();
    let port = url.port().unwrap_or(if url.scheme() == "https" { 443 } else { 80 });
    let basic_auth = if !url.username().is_empty() {
        let creds = format!("{}:{}", url.username(), url.password().unwrap_or(""));
        Some(base64::engine::general_purpose::STANDARD.encode(creds))
    } else {
        None
    };
    Some(ProxyTarget { host, port, basic_auth })
}

async fn tcp_to(host: &str, port: u16) -> Result<TcpStream> {
    let stream = tokio::time::timeout(
        Duration::from_secs(10),
        TcpStream::connect((host, port)),
    )
    .await
    .map_err(|_| anyhow!("tcp connect timeout to {host}:{port}"))??;
    stream.set_nodelay(true).ok();
    Ok(stream)
}

/// Open a raw TCP stream to `host:port`, tunnelling through the HTTPS proxy
/// from the environment when one is configured.
async fn open_tcp(host: &str, port: u16) -> Result<TcpStream> {
    match https_proxy() {
        None => tcp_to(host, port).await,
        Some(p) => {
            let mut stream = tcp_to(&p.host, p.port)
                .await
                .with_context(|| format!("connecting to proxy {}:{}", p.host, p.port))?;
            let mut req = format!(
                "CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\nProxy-Connection: keep-alive\r\n"
            );
            if let Some(auth) = &p.basic_auth {
                req.push_str(&format!("Proxy-Authorization: Basic {auth}\r\n"));
            }
            req.push_str("\r\n");
            stream.write_all(req.as_bytes()).await?;

            // Read headers until CRLFCRLF (response body is not expected on 200).
            let mut buf = Vec::with_capacity(512);
            let mut byte = [0u8; 1];
            loop {
                let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut byte))
                    .await
                    .map_err(|_| anyhow!("proxy CONNECT timeout"))??;
                if n == 0 {
                    bail!("proxy closed during CONNECT");
                }
                buf.push(byte[0]);
                if buf.len() > 16 * 1024 {
                    bail!("oversized proxy CONNECT response");
                }
                if buf.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let head = String::from_utf8_lossy(&buf);
            let status_line = head.lines().next().unwrap_or("");
            if !status_line.contains(" 200") {
                bail!("proxy CONNECT to {host}:{port} refused: {status_line}");
            }
            Ok(stream)
        }
    }
}

/// Dial a wss:// URL (TLS always), honoring HTTPS_PROXY and extra CA bundles.
pub async fn connect_ws(url_str: &str) -> Result<Ws> {
    let url = Url::parse(url_str).with_context(|| format!("bad ws url {url_str}"))?;
    if url.scheme() != "wss" {
        bail!("only wss:// urls are supported, got {url_str}");
    }
    let host = url.host_str().ok_or_else(|| anyhow!("no host in {url_str}"))?.to_string();
    let port = url.port().unwrap_or(443);

    let tcp = open_tcp(&host, port).await?;
    let server_name = ServerName::try_from(host.clone())
        .map_err(|_| anyhow!("invalid TLS server name {host}"))?;
    let tls = tokio::time::timeout(
        Duration::from_secs(10),
        tls_connector().connect(server_name, tcp),
    )
    .await
    .map_err(|_| anyhow!("tls handshake timeout with {host}"))??;

    let (ws, _resp) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::client_async(url_str, tls),
    )
    .await
    .map_err(|_| anyhow!("websocket handshake timeout with {host}"))?
    .with_context(|| format!("websocket handshake with {host}"))?;
    Ok(ws)
}

/// Shared HTTP client: rustls, gzip, honors proxy env vars, trusts extra CAs.
pub fn http_client(timeout_s: u64) -> Result<reqwest::Client> {
    let mut b = reqwest::Client::builder()
        .use_rustls_tls()
        .timeout(Duration::from_secs(timeout_s))
        .connect_timeout(Duration::from_secs(8))
        .pool_idle_timeout(Duration::from_secs(60))
        .tcp_nodelay(true)
        .user_agent("pm-latency-bot/0.1");
    for path in ca_bundle_candidates() {
        if let Ok(pem) = std::fs::read(&path) {
            if let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem) {
                for c in certs {
                    b = b.add_root_certificate(c);
                }
            }
        }
    }
    Ok(b.build()?)
}

/// One-time process-wide rustls provider install (ring). Safe to call twice.
pub fn init_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
