use crate::model::SERVICE_DIR;
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use security_framework::{
    base::Error,
    certificate::SecCertificate,
    item::{
        AddRef, ItemAddOptions, ItemAddValue, ItemClass, ItemSearchOptions, Limit, Location,
        Reference, SearchResult,
    },
    os::macos::keychain::{SecKeychain, SecPreferencesDomain},
    policy::SecPolicy,
    secure_transport::SslProtocolSide,
    trust_settings::{Domain, TrustSettings, TrustSettingsForCertificate},
};
use security_framework_sys::{
    base::{errSecDuplicateItem, errSecItemNotFound, errSecSuccess, SecCertificateRef},
    trust_settings::{
        kSecTrustSettingsResultTrustRoot, SecTrustSettingsCopyTrustSettings,
        SecTrustSettingsDomain, SecTrustSettingsSetTrustSettings,
    },
};
use std::{
    fs,
    io::ErrorKind,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    ptr,
};

extern "C" {
    fn SecTrustSettingsRemoveTrustSettings(
        cert: SecCertificateRef,
        domain: SecTrustSettingsDomain,
    ) -> i32;
}

fn certificate_path() -> PathBuf {
    Path::new(SERVICE_DIR).join("localhost-ca.cer")
}

pub fn published_certificate() -> Result<Option<Vec<u8>>, String> {
    let path = certificate_path();
    for ancestor in path
        .ancestors()
        .skip(1)
        .take_while(|path| *path != Path::new("/"))
    {
        let metadata = match fs::symlink_metadata(ancestor) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("无法读取本机证书目录：{error}")),
        };
        if !metadata.is_dir() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return Err("LanDNS 本机证书目录权限无效。".into());
        }
    }
    match fs::symlink_metadata(&path) {
        Ok(metadata)
            if metadata.is_file() && metadata.uid() == 0 && metadata.mode() & 0o022 == 0 =>
        {
            fs::read(path)
                .map(Some)
                .map_err(|error| format!("无法读取 LanDNS 本机证书：{error}"))
        }
        Ok(_) => Err("LanDNS 本机证书文件权限无效。".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取 LanDNS 本机证书：{error}")),
    }
}

fn published_root() -> Result<SecCertificate, String> {
    let der = published_certificate()?.ok_or("请先保存并启用一个 .localhost 项目。")?;
    SecCertificate::from_der(&der).map_err(|error| format!("LanDNS 本机证书格式无效：{error}"))
}

fn domain_trust(cert: &SecCertificate, domain: Domain) -> Option<bool> {
    let mut settings = ptr::null();
    let result = unsafe {
        SecTrustSettingsCopyTrustSettings(cert.as_concrete_TypeRef(), domain.into(), &mut settings)
    };
    if result != errSecSuccess || settings.is_null() {
        return None;
    }
    // An explicitly empty array means the root is trusted for all policies.
    let settings = unsafe { CFArray::<CFType>::wrap_under_create_rule(settings) };
    if settings.is_empty() {
        return Some(true);
    }
    match TrustSettings::new(domain)
        .tls_trust_settings_for_certificate(cert)
        .ok()
        .flatten()?
    {
        TrustSettingsForCertificate::TrustRoot | TrustSettingsForCertificate::TrustAsRoot => {
            Some(true)
        }
        TrustSettingsForCertificate::Deny => Some(false),
        _ => None,
    }
}

fn root_is_trusted(cert: &SecCertificate) -> bool {
    domain_trust(cert, Domain::User)
        .or_else(|| domain_trust(cert, Domain::Admin))
        .unwrap_or(false)
}

pub fn is_trusted() -> bool {
    published_root().is_ok_and(|cert| root_is_trusted(&cert))
}

pub fn trust() -> Result<(), String> {
    let certificate = published_root()?;
    if root_is_trusted(&certificate) {
        return Ok(());
    }
    let keychain = user_keychain()?;
    let mut item = ItemAddOptions::new(ItemAddValue::Ref(AddRef::Certificate(certificate.clone())));
    item.set_location(Location::FileKeychain(keychain.clone()));
    let added = match item.add() {
        Ok(()) => true,
        Err(error) if error.code() == errSecDuplicateItem => false,
        Err(error) => return Err(format!("无法把 LanDNS 证书添加到当前用户的钥匙串：{error}")),
    };
    let settings = CFDictionary::from_CFType_pairs(&[
        (
            CFString::from_static_string("kSecTrustSettingsPolicy"),
            SecPolicy::create_ssl(SslProtocolSide::SERVER, None).as_CFType(),
        ),
        (
            CFString::from_static_string("kSecTrustSettingsResult"),
            CFNumber::from(kSecTrustSettingsResultTrustRoot as i32).as_CFType(),
        ),
    ]);
    let result = unsafe {
        SecTrustSettingsSetTrustSettings(
            certificate.as_concrete_TypeRef(),
            Domain::User.into(),
            settings.as_CFTypeRef(),
        )
    };
    if result != errSecSuccess {
        if added {
            let _ = delete_certificate(&keychain, &certificate.to_der());
        }
        return Err(format!(
            "macOS 未能信任 LanDNS 本机证书：{}",
            Error::from_code(result)
        ));
    }
    Ok(())
}

pub fn open_certificate() -> Result<(), String> {
    published_root()?;
    let mut open = Command::new("/usr/bin/open");
    let system_app = "/System/Library/CoreServices/Applications/Keychain Access.app";
    if Path::new(system_app).is_dir() {
        open.args(["-a", system_app]);
    } else {
        open.args(["-b", "com.apple.keychainaccess"]);
    }
    let status = open
        .arg(certificate_path())
        .status()
        .map_err(|error| format!("无法打开钥匙串访问：{error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("无法在钥匙串访问中打开 LanDNS 本机证书。".into())
    }
}

fn user_keychain() -> Result<SecKeychain, String> {
    SecKeychain::default_for_domain(SecPreferencesDomain::User)
        .map_err(|error| format!("无法访问当前用户的钥匙串：{error}"))
}

fn delete_certificate(keychain: &SecKeychain, der: &[u8]) -> Result<(), String> {
    let results = ItemSearchOptions::new()
        .class(ItemClass::certificate())
        .keychains(std::slice::from_ref(keychain))
        .load_refs(true)
        .limit(Limit::All)
        .search();
    match results {
        Ok(results) => {
            for result in results {
                let SearchResult::Ref(Reference::Certificate(cert)) = result else {
                    continue;
                };
                if cert.to_der() == der {
                    cert.delete()
                        .map_err(|error| format!("无法从钥匙串移除 LanDNS 本机证书：{error}"))?;
                }
            }
            Ok(())
        }
        Err(error) if error.code() == errSecItemNotFound => Ok(()),
        Err(error) => Err(format!("无法在钥匙串查找 LanDNS 本机证书：{error}")),
    }
}

pub fn remove_trust(der: &[u8]) -> Result<(), String> {
    let certificate = SecCertificate::from_der(der)
        .map_err(|error| format!("LanDNS 本机证书格式无效：{error}"))?;
    let result = unsafe {
        SecTrustSettingsRemoveTrustSettings(certificate.as_concrete_TypeRef(), Domain::User.into())
    };
    if result != errSecSuccess && result != errSecItemNotFound {
        return Err(format!(
            "无法撤销 LanDNS 本机证书的信任：{}",
            Error::from_code(result)
        ));
    }
    delete_certificate(&user_keychain()?, der)
}
