//! Detached P0 admission for a future packaged synthetic cold check.
//!
//! Not included by the ordinary launcher. Neither package metadata nor command
//! line is a trust source. No available native verifier means no startup plan,
//! even when all the metadata and request syntax match.

#![forbid(unsafe_code)]

use std::net::{Ipv4Addr, SocketAddrV4};

pub(crate) const PACKED_NAME: &str = "chatcoder-packaged-synthetic-cold-v1";
pub(crate) const MARKER_SCHEMA: &str = "chatcoder-packed-synthetic-cold-v1";
pub(crate) const REQUEST_SWITCH: &str = "--chatcoder-packaged-synthetic-cold-v1";

/// Typed form of the four `chatcoderSyntheticCold` keys (`schema`,
/// `testOnly`, `rustSha256`, `vueSha256`), not an attestation. A future native
/// reader must reject missing, duplicate, mixed ordinary and extra metadata
/// before constructing this input, then verify the actual artifact bytes.
pub(crate) struct ColdMarker<'a> {
    pub(crate) schema: &'a str,
    pub(crate) test_only: bool,
    pub(crate) rust_sha256: &'a str,
    pub(crate) vue_sha256: &'a str,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ColdDenied {
    NotColdArtifact,
    InvalidMarker,
    ExplicitColdRequestRequired,
    UnsupportedColdArguments,
    TrustedSupervisorUnavailable,
}

impl ColdDenied {
    pub(crate) const fn code(self) -> &'static str {
        match self {
            Self::NotColdArtifact => "ordinary_package_has_no_cold_entry",
            Self::InvalidMarker => "invalid_cold_package_identity",
            Self::ExplicitColdRequestRequired | Self::UnsupportedColdArguments => "exact_flag_required",
            Self::TrustedSupervisorUnavailable => "trusted_supervisor_unavailable",
        }
    }
}

/// No caller can forge a plan from a path, an environment variable, a flag or
/// a self-reported PID/pipe name. The only constructor consumes native proof.
pub(crate) struct ColdPlan {
    _same_launch: native::VerifiedSameLaunch,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ColdExit {
    VerifiedSupervisorPipe,
}

pub(crate) struct ColdLimits {
    pub(crate) init_arg: &'static str,
    pub(crate) bind: SocketAddrV4,
    pub(crate) exit: ColdExit,
}

const COLD_LIMITS: ColdLimits = ColdLimits {
    init_arg: "--init-empty",
    // A future supervisor must read and verify the actual ephemeral listener
    // from same-launch readiness, not trust a port from the child argv/env.
    bind: SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0),
    exit: ColdExit::VerifiedSupervisorPipe,
};

impl ColdPlan {
    pub(crate) fn limits(&self) -> &'static ColdLimits {
        &COLD_LIMITS
    }

    /// The future *separate* listener must check the raw origin-form target.
    /// This is not authorization for the normal health, batch or tool router.
    pub(crate) fn permits_http(&self, method: &str, raw_target: &str) -> bool {
        exact_health(method, raw_target)
    }
}

fn exact_health(method: &str, raw_target: &str) -> bool {
    method == "GET" && raw_target == "/api/health"
}

fn sha256_claim(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `args` must be the complete command-line tail (no executable token).
/// Denial is terminal for this branch. It never selects ordinary startup.
pub(crate) fn admit_cold(
    packed_name: Option<&str>,
    marker: Option<&ColdMarker<'_>>,
    args: &[&str],
) -> Result<ColdPlan, ColdDenied> {
    if packed_name != Some(PACKED_NAME) {
        return Err(ColdDenied::NotColdArtifact);
    }
    let marker = marker.ok_or(ColdDenied::InvalidMarker)?;
    if marker.schema != MARKER_SCHEMA
        || !marker.test_only
        || !sha256_claim(marker.rust_sha256)
        || !sha256_claim(marker.vue_sha256)
    {
        return Err(ColdDenied::InvalidMarker);
    }
    if !args.contains(&REQUEST_SWITCH) {
        return Err(ColdDenied::ExplicitColdRequestRequired);
    }
    if args != [REQUEST_SWITCH] {
        return Err(ColdDenied::UnsupportedColdArguments);
    }
    let same_launch = native::verify_same_launch(marker)?;
    Ok(ColdPlan { _same_launch: same_launch })
}

mod native {
    use super::{ColdDenied, ColdMarker};

    // Intentionally uninhabited: not a mockable trait, bool or external token.
    pub(super) enum VerifiedSameLaunch {}

    // A future implementation must bind actual artifact bytes, a new private
    // root held by native handle and the authenticated inherited supervisor
    // pipe to one launch. Lack of proof must still precede all profile access
    // and worker/listener creation. No PATH/env/metadata fallback.
    pub(super) fn verify_same_launch(
        _marker: &ColdMarker<'_>,
    ) -> Result<VerifiedSameLaunch, ColdDenied> {
        Err(ColdDenied::TrustedSupervisorUnavailable)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn marker() -> ColdMarker<'static> {
        ColdMarker {
            schema: MARKER_SCHEMA,
            test_only: true,
            rust_sha256: A,
            vue_sha256: B,
        }
    }

    #[test]
    fn exact_intent_and_marker_still_have_no_native_proof() {
        for _ in 0..2 {
            let denial = admit_cold(Some(PACKED_NAME), Some(&marker()), &[REQUEST_SWITCH])
                .err()
                .expect("no native verifier exists in P0");
            assert_eq!(denial, ColdDenied::TrustedSupervisorUnavailable);
            assert_eq!(denial.code(), "trusted_supervisor_unavailable");
        }
    }

    #[test]
    fn ordinary_rc4_or_absent_artifact_is_not_a_cold_candidate() {
        for name in [None, Some("chatcoder-local-uservalidation-dec22-rc4"), Some("chatcoder")] {
            assert_eq!(
                admit_cold(name, Some(&marker()), &[REQUEST_SWITCH]).err(),
                Some(ColdDenied::NotColdArtifact)
            );
        }
    }

    #[test]
    fn marker_is_required_and_strictly_test_only() {
        let old = ColdMarker { schema: "chatcoder-packed-synthetic-cold-v0", ..marker() };
        let production = ColdMarker { test_only: false, ..marker() };
        for claim in [None, Some(&old), Some(&production)] {
            assert_eq!(
                admit_cold(Some(PACKED_NAME), claim, &[REQUEST_SWITCH]).err(),
                Some(ColdDenied::InvalidMarker)
            );
        }
    }

    #[test]
    fn both_digest_claims_must_be_well_formed_but_are_not_attestation() {
        let short = ColdMarker { rust_sha256: &A[..63], ..marker() };
        let invalid_digest = "g".repeat(64);
        let non_hex = ColdMarker { vue_sha256: &invalid_digest, ..marker() };
        let upper_digest = A.to_ascii_uppercase();
        let uppercase = ColdMarker { vue_sha256: &upper_digest, ..marker() };
        for claim in [&short, &non_hex, &uppercase] {
            assert_eq!(
                admit_cold(Some(PACKED_NAME), Some(claim), &[REQUEST_SWITCH]).err(),
                Some(ColdDenied::InvalidMarker)
            );
        }
    }

    #[test]
    fn exact_explicit_request_not_generic_installer_or_check() {
        for args in [&[][..], &["--chatcoder-native-check"], &["--init-empty"], &["--writable"]] {
            assert_eq!(
                admit_cold(Some(PACKED_NAME), Some(&marker()), args).err(),
                Some(ColdDenied::ExplicitColdRequestRequired)
            );
        }
    }

    #[test]
    fn no_forwarded_arguments_or_fake_witness() {
        for arg in [
            REQUEST_SWITCH, "--init-empty", "--writable", "--profile=fake",
            "--url=http://127.0.0.1:1234", "--pipe=fake", "--same-launch=true",
            "--rust-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            assert_eq!(
                admit_cold(Some(PACKED_NAME), Some(&marker()), &[REQUEST_SWITCH, arg]).err(),
                Some(ColdDenied::UnsupportedColdArguments)
            );
        }
    }

    #[test]
    fn future_policy_is_init_empty_numeric_health_and_supervisor_exit() {
        assert_eq!(COLD_LIMITS.init_arg, "--init-empty");
        assert_eq!(COLD_LIMITS.bind.ip().octets(), [127, 0, 0, 1]);
        assert_eq!(COLD_LIMITS.bind.port(), 0);
        assert_eq!(COLD_LIMITS.exit, ColdExit::VerifiedSupervisorPipe);
        assert!(exact_health("GET", "/api/health"));
        for (method, target) in [
            ("HEAD", "/api/health"), ("POST", "/api/health"),
            ("GET", "/api/health?x=1"), ("GET", "http://127.0.0.1/api/health"),
            ("GET", "/api/%68ealth"), ("GET", "/api/health/"),
            ("GET", "/ws/global"), ("POST", "/api/batch"),
            ("POST", "/api/turns"), ("GET", "/api/credentials"),
            ("POST", "/api/exit"),
        ] {
            assert!(!exact_health(method, target), "{method} {target}");
        }
    }
}
