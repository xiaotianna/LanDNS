use crate::model::{is_localhost_name, valid_dns_name};
use std::{
    fs,
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};
use tokio_rustls::{
    rustls::{
        self,
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    },
    TlsAcceptor,
};

const CA_CERT: &str = "ca.pem";
const CA_KEY: &str = "ca-key.pem";
const CA_CONFIG: &str = "[req]
prompt = no
distinguished_name = subject
[subject]
CN = LanDNS Local CA
[ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:localhost
";
const SERVER_CONFIG: &str = "[req]
prompt = no
distinguished_name = subject
[subject]
CN = LanDNS Loopback
[server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
authorityKeyIdentifier = keyid, issuer
subjectAltName = @hosts
[hosts]
";
const NEW_KEY: &[&str] = &[
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    // LibreSSL otherwise emits explicit curve parameters that strict clients reject.
    "-pkeyopt",
    "ec_param_enc:named_curve",
    "-nodes",
    "-sha256",
];

fn certificate_io(error: std::io::Error) -> String {
    format!("无法读写本机 HTTPS 证书：{error}")
}

fn private_staging(parent: &Path) -> Result<tempfile::TempDir, String> {
    tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)
        .map_err(certificate_io)
}

fn openssl(directory: &Path, arguments: &[&str]) -> Result<(), String> {
    let output = Command::new("/usr/bin/openssl")
        .args(arguments)
        .current_dir(directory)
        .env_clear()
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("无法运行系统 OpenSSL：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "本机 HTTPS 证书操作失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

fn check_ca(directory: &Path) -> Result<PathBuf, String> {
    let certificate = directory.join(CA_CERT);
    let directory_metadata = fs::symlink_metadata(directory).map_err(certificate_io)?;
    if !directory_metadata.is_dir() || directory_metadata.permissions().mode() & 0o077 != 0 {
        return Err("本机 CA 目录权限无效。".into());
    }
    let key = fs::symlink_metadata(directory.join(CA_KEY)).map_err(certificate_io)?;
    if !key.is_file() || key.permissions().mode() & 0o077 != 0 {
        return Err("本机 CA 私钥权限无效。".into());
    }
    if !fs::symlink_metadata(&certificate)
        .map_err(certificate_io)?
        .is_file()
    {
        return Err("本机 CA 证书文件无效。".into());
    }
    Ok(certificate)
}

pub fn ensure_ca(directory: &Path) -> Result<PathBuf, String> {
    match fs::symlink_metadata(directory) {
        Ok(_) => return check_ca(directory),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(certificate_io(error)),
    }
    let parent = directory.parent().ok_or("本机 CA 目录无效。")?;
    let staging = private_staging(parent)?;
    let config = staging.path().join("ca.cnf");
    fs::write(&config, CA_CONFIG).map_err(certificate_io)?;
    let mut arguments = vec!["req", "-x509"];
    arguments.extend_from_slice(NEW_KEY);
    arguments.extend_from_slice(&[
        "-days",
        "3650",
        "-config",
        "ca.cnf",
        "-extensions",
        "ca",
        "-keyout",
        CA_KEY,
        "-out",
        CA_CERT,
    ]);
    openssl(staging.path(), &arguments)?;
    fs::set_permissions(
        staging.path().join(CA_KEY),
        fs::Permissions::from_mode(0o600),
    )
    .map_err(certificate_io)?;
    fs::remove_file(config).map_err(certificate_io)?;
    fs::rename(staging.path(), directory).map_err(certificate_io)?;
    check_ca(directory)
}

pub fn acceptor(directory: &Path, names: &[String]) -> Result<TlsAcceptor, String> {
    if names.is_empty()
        || names
            .iter()
            .any(|name| !is_localhost_name(name) || !valid_dns_name(name))
    {
        return Err("本机 HTTPS 证书需要有效的 localhost 域名。".into());
    }
    check_ca(directory)?;
    let staging = private_staging(directory)?;
    let mut config = SERVER_CONFIG.to_owned();
    for (index, name) in names.iter().enumerate() {
        config.push_str(&format!("DNS.{} = {name}\n", index + 1));
    }
    fs::write(staging.path().join("server.cnf"), config).map_err(certificate_io)?;
    let mut arguments = vec!["req", "-new"];
    arguments.extend_from_slice(NEW_KEY);
    arguments.extend_from_slice(&[
        "-config",
        "server.cnf",
        "-keyout",
        "server-key.pem",
        "-out",
        "server.csr",
    ]);
    openssl(staging.path(), &arguments)?;
    let key = staging.path().join("server-key.pem");
    fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).map_err(certificate_io)?;
    openssl(
        staging.path(),
        &[
            "x509",
            "-req",
            "-in",
            "server.csr",
            "-CA",
            "../ca.pem",
            "-CAkey",
            "../ca-key.pem",
            "-CAcreateserial",
            "-CAserial",
            "serial",
            "-days",
            "365",
            "-sha256",
            "-extfile",
            "server.cnf",
            "-extensions",
            "server",
            "-out",
            "server.pem",
        ],
    )?;
    let certificate = CertificateDer::from_pem_file(staging.path().join("server.pem"))
        .map_err(|error| format!("无法读取本机 HTTPS 证书：{error}"))?;
    let key = PrivateKeyDer::from_pem_file(key)
        .map_err(|error| format!("无法读取本机 HTTPS 私钥：{error}"))?;
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|error| error.to_string())?
    .with_no_client_auth()
    .with_single_cert(vec![certificate], key)
    .map_err(|error| format!("无法配置本机 HTTPS 证书：{error}"))?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}
