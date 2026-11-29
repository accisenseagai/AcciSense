//! Which cameras go into the next batch. Pure (no clock, no locks), so it is tested on its own:
//! `rustc --edition 2021 --test src/sched.rs -o target/sched_test && target/sched_test`

/// One camera as the scheduler sees it.
#[derive(Clone, Debug)]
pub struct Candidate {
    /// has a frame that was not served yet
    pub fresh: bool,
    /// 0 = normal; higher = something is happening there (served first, at a higher rate)
    pub priority: u8,
    /// seconds since its last served frame; None = never served
    pub since_served: Option<f64>,
}

/// Indexes of the cameras for the next batch, at most `max_batch`.
///
/// A camera qualifies when it has a fresh frame and its rate cap allows it: `max_fps * (1 + priority)` frames per
/// second (`max_fps <= 0` = no cap). Among those, higher priority first, then the one that has waited longest, so
/// every camera gets its turn when the GPU cannot keep up with all of them.
pub fn pick(cands: &[Candidate], max_batch: usize, max_fps: f64) -> Vec<usize> {
    let mut ok: Vec<usize> = (0..cands.len())
        .filter(|&i| {
            let c = &cands[i];
            c.fresh
                && (max_fps <= 0.0
                    || c.since_served.map_or(true, |s| s >= 1.0 / (max_fps * (1.0 + c.priority as f64))))
        })
        .collect();
    let waited = |c: &Candidate| c.since_served.unwrap_or(f64::INFINITY);
    ok.sort_by(|&a, &b| {
        let (ca, cb) = (&cands[a], &cands[b]);
        cb.priority.cmp(&ca.priority).then(waited(cb).partial_cmp(&waited(ca)).unwrap_or(std::cmp::Ordering::Equal))
    });
    ok.truncate(max_batch);
    ok
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(fresh: bool, priority: u8, since: Option<f64>) -> Candidate {
        Candidate { fresh, priority, since_served: since }
    }

    #[test]
    fn only_fresh_frames() {
        assert_eq!(pick(&[c(false, 0, None), c(true, 0, None)], 8, 0.0), vec![1]);
    }

    #[test]
    fn longest_waiting_first_and_batch_limit() {
        let cams = [c(true, 0, Some(0.1)), c(true, 0, Some(0.5)), c(true, 0, None)];
        assert_eq!(pick(&cams, 2, 0.0), vec![2, 1]);
    }

    #[test]
    fn priority_goes_first() {
        let cams = [c(true, 0, Some(5.0)), c(true, 2, Some(0.2))];
        assert_eq!(pick(&cams, 1, 0.0), vec![1]);
    }

    #[test]
    fn rate_cap_and_priority_raise_it() {
        // 10 fps cap: served 0.05 s ago = too soon; priority 1 doubles the cap to 20 fps, so 0.05 s is enough
        let cams = [c(true, 0, Some(0.05)), c(true, 1, Some(0.05)), c(true, 0, Some(0.2))];
        assert_eq!(pick(&cams, 8, 10.0), vec![1, 2]);
    }
}
