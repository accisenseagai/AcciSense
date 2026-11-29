//! RTSP addresses as people type them: shared by the gateway and the relay.

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

// RFC 3986 unreserved characters stay; everything else in a user name or password is percent-encoded.
const UNRESERVED: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

/// Percent-encodes the user name and password, so a password typed as-is ("p@ss#1") still works. Already-encoded
/// credentials stay as they are. The host is whatever follows the last "@".
pub fn normalize_rtsp(url: &str) -> String {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    let Some(scheme_len) = ["rtsp://", "rtsps://"].iter().find(|s| lower.starts_with(**s)).map(|s| s.len()) else { return url.to_string() };
    let rest = &url[scheme_len..];
    let Some(at) = rest.rfind('@') else { return url.to_string() };
    let (userinfo, host_path) = (&rest[..at], &rest[at + 1..]);
    if host_path.split('/').next().unwrap_or("").is_empty() {
        return url.to_string();
    }
    let encode = |part: &str| utf8_percent_encode(&percent_decode_str(part).decode_utf8_lossy(), UNRESERVED).to_string();
    let credentials = match userinfo.split_once(':') {
        Some((user, password)) => format!("{}:{}", encode(user), encode(password)),
        None => encode(userinfo),
    };
    format!("{}{credentials}@{host_path}", &url[..scheme_len])
}

/// The relay apps add "?loc=<lat>,<lng>" (where the relay, next to the camera, is) to the address they show, for the
/// dashboard to place the camera on the map. The camera stream itself does not need it, so the gateway drops it.
#[allow(dead_code)] // the relay shares this module but only the gateway needs it
pub fn without_loc(url: &str) -> String {
    let url = url.trim();
    let Some((base, query)) = url.split_once('?') else { return url.to_string() };
    let kept: Vec<&str> = query.split('&').filter(|p| !p.starts_with("loc=") && !p.is_empty()).collect();
    if kept.is_empty() { base.to_string() } else { format!("{base}?{}", kept.join("&")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtsp_passwords_are_encoded_once() {
        assert_eq!(normalize_rtsp("rtsp://admin:p@ss#1@192.168.1.64:554/Streaming/101"), "rtsp://admin:p%40ss%231@192.168.1.64:554/Streaming/101");
        assert_eq!(normalize_rtsp("rtsp://admin:p%40ss@cam/x"), "rtsp://admin:p%40ss@cam/x");
        assert_eq!(normalize_rtsp("RTSP://u@cam:554"), "RTSP://u@cam:554");
        assert_eq!(normalize_rtsp(" rtsp://cam/stream "), "rtsp://cam/stream");
        assert_eq!(normalize_rtsp("rtsp://user:pw@/nohost"), "rtsp://user:pw@/nohost");
    }

    #[test]
    fn relay_location_is_dropped() {
        assert_eq!(without_loc("rtsp://100.1.2.3:8554/camera-ab?loc=13.75650,121.05830"), "rtsp://100.1.2.3:8554/camera-ab");
        assert_eq!(without_loc("rtsp://cam/x?a=1&loc=1,2&b=2"), "rtsp://cam/x?a=1&b=2");
        assert_eq!(without_loc(" rtsp://cam/x "), "rtsp://cam/x");
    }
}
