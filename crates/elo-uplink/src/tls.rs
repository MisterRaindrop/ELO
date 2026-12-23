//! The same trust policy is used for registration and authenticated WebSockets.
use crate::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{self, WebPkiSupportedAlgorithms},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};
use sha2::{Digest, Sha256};
use std::{path::Path, sync::Arc};

pub fn roots(ca: Option<&Path>) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if let Some(path) = ca {
        let before = roots.len();
        for cert in CertificateDer::pem_file_iter(path)? {
            roots.add(cert?)?;
        }
        if roots.len() == before {
            return Err("empty CA certificate file".into());
        }
    }
    Ok(roots)
}

pub fn config(ca: Option<&Path>, pin: Option<&str>) -> Result<Arc<ClientConfig>> {
    // Keep the workspace ring provider on the two musl targets.
    #[allow(deprecated)]
    let provider = crypto::ring::default_provider();
    let algorithms = provider.signature_verification_algorithms;
    let builder = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()?;
    let store = roots(ca)?;
    let cfg = if let Some(pin) = pin {
        let raw = pin
            .strip_prefix("SHA256:")
            .or_else(|| pin.strip_prefix("sha256:"))
            .or_else(|| pin.strip_prefix("sha256/"))
            .unwrap_or(pin);
        let hash = hex::decode(raw.replace(':', ""))
            .or_else(|_| STANDARD.decode(raw))?
            .try_into()
            .map_err(|_| "invalid SHA-256 fingerprint")?;
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Pinned { hash, algorithms }))
            .with_no_client_auth()
    } else {
        if store.is_empty() {
            return Err("no CA roots available, specify --ca-cert or fingerprint".into());
        }
        builder.with_root_certificates(store).with_no_client_auth()
    };
    Ok(Arc::new(cfg))
}

// Pinning replaces CA/hostname trust with the exact out-of-band leaf DER
// digest. TLS CertificateVerify must still prove possession of its key.
#[derive(Debug)]
struct Pinned {
    hash: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> std::result::Result<ServerCertVerified, Error> {
        if Sha256::digest(leaf.as_ref())[..] != self.hash {
            return Err(Error::General(
                "relay certificate fingerprint mismatch".into(),
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        crypto::verify_tls12_signature(msg, cert, sig, &self.algorithms)
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        crypto::verify_tls13_signature(msg, cert, sig, &self.algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}
