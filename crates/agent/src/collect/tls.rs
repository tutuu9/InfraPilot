//! Reads a server's certificate even when it is invalid, and reports validity separately.

use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use anyhow::Context;
use infrapilot_protocol::TlsInfo;
use rustls::{
    ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::aws_lc_rs,
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};
use tokio::net::TcpStream;
use x509_parser::prelude::{FromDer, X509Certificate};

#[derive(Debug, Default, Clone)]
struct Observed {
    leaf: Vec<u8>,
    error: Option<String>,
}

/// Accepts any certificate, but records what the normal verifier would have said. The connection is closed
/// right after the handshake and never carries data.
#[derive(Debug)]
struct Recorder {
    inner: Arc<WebPkiServerVerifier>,
    observed: Arc<Mutex<Observed>>,
}

impl ServerCertVerifier for Recorder {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verdict = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        if let Ok(mut observed) = self.observed.lock() {
            observed.leaf = end_entity.to_vec();
            observed.error = verdict.err().map(|e| e.to_string());
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

pub fn root_store(extra: Option<&Path>) -> anyhow::Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    for cert in rustls_native_certs::load_native_certs().certs {
        // Some distributions ship roots rustls cannot parse; they are simply not trusted.
        roots.add(cert).ok();
    }
    if let Some(path) = extra {
        for cert in CertificateDer::pem_file_iter(path)
            .with_context(|| format!("cannot read {}", path.display()))?
        {
            roots.add(cert?)?;
        }
    }
    Ok(roots)
}

pub struct Inspection {
    pub info: TlsInfo,
    pub error: Option<String>,
}

pub async fn inspect(
    address: &str,
    server_name: &str,
    ca_file: Option<&Path>,
) -> anyhow::Result<Inspection> {
    let observed = Arc::new(Mutex::new(Observed::default()));
    let provider = Arc::new(aws_lc_rs::default_provider());
    let roots = root_store(ca_file)?;
    anyhow::ensure!(
        !roots.is_empty(),
        "no trusted certificate authorities found"
    );
    let recorder = Recorder {
        inner: WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
            .build()?,
        observed: observed.clone(),
    };
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(recorder))
        .with_no_client_auth();

    let name = ServerName::try_from(server_name.to_owned()).context("invalid server name")?;
    let stream = TcpStream::connect(address)
        .await
        .context("cannot connect")?;
    tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(name, stream)
        .await
        .context("TLS handshake failed")?;

    let observed = observed.lock().map(|o| o.clone()).unwrap_or_default();
    describe(&observed.leaf, observed.error, crate::clock::now_ms())
}

fn describe(leaf: &[u8], error: Option<String>, now_ms: i64) -> anyhow::Result<Inspection> {
    let (_, cert) = X509Certificate::from_der(leaf)
        .map_err(|e| anyhow::anyhow!("unreadable certificate: {e}"))?;
    let not_after = cert.validity().not_after.timestamp() * 1000;
    Ok(Inspection {
        info: TlsInfo {
            not_after,
            days_left: (not_after - now_ms) as f64 / 86_400_000.0,
            issuer: cert.issuer().to_string(),
            subject: cert.subject().to_string(),
            trusted: error.is_none(),
        },
        error,
    })
}
