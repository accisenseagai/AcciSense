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
}
