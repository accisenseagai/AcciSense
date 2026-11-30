//! The accident engine for Python: same methods as detect_accidents.AccidentEngine, so evaluate.py-style replays and
//! the pipeline can switch between the two. update() and damage_scan() return [(confidence, ids, box, impact, info)].

use crate::engine;
use numpy::{PyArray1, PyArray2, PyArrayMethods, PyReadonlyArray2, PyUntypedArrayMethods};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList, PySet, PyTuple};

fn alert_to_py<'py>(py: Python<'py>, a: &engine::Alert) -> PyResult<Bound<'py, PyTuple>> {
    let info = PyDict::new(py);
    info.set_item("t_event", a.info.t_event)?;
    info.set_item("reasons", a.info.reasons.clone())?;
    info.set_item("evidence", a.info.evidence)?;
    info.set_item("degraded", a.info.degraded)?;
    info.set_item("kind", a.info.kind)?;
    info.set_item("vru", a.info.vru)?;
    let ids = PyTuple::new(py, a.ids.iter())?;
    let bx = PyTuple::new(py, a.bx.iter())?;
    PyTuple::new(py, [a.conf.into_pyobject(py)?.into_any(), ids.into_any(), bx.into_any(), a.impact.into_pyobject(py)?.into_any(), info.into_any()])
}

fn flag(cond: Option<&Bound<'_, PyDict>>, name: &str) -> PyResult<bool> {
    match cond {
        Some(d) => match d.get_item(name)? {
            Some(v) => v.is_truthy(),
            None => Ok(false),
        },
        None => Ok(false),
    }
}

#[pyclass(name = "AccidentEngine", unsendable)]
pub struct PyEngine {
    inner: engine::Engine,
}

#[pymethods]
impl PyEngine {
    #[new]
    #[pyo3(signature = (level_of=None))]
    fn new(level_of: Option<std::collections::HashMap<i64, i64>>) -> Self {
        let mut map = indexmap::IndexMap::new();
        for (k, v) in level_of.unwrap_or_default() {
            map.insert(k, v);
        }
        PyEngine { inner: engine::Engine::new(map) }
    }

    fn scene_cut(&mut self) {
        self.inner.scene_cut();
    }

    fn canon(&self, tid: i64) -> i64 {
        self.inner.canon(tid)
    }

    fn view_due(&self, t: f64) -> bool {
        self.inner.view_due(t)
    }

    fn scan_due(&mut self, t: f64) -> bool {
        self.inner.scan_due(t)
    }

    /// False when a damage-model look cannot lead to an alert now (no recent hard brake, no open site): skip the model.
    fn damage_wanted(&self, t: f64) -> bool {
        self.inner.damage_wanted(t)
    }

    fn idle(&mut self, t: f64) -> bool {
        self.inner.idle(t)
    }

    /// dets: Nx7 float32 (x1, y1, x2, y2, track id, conf, class); cond: SceneMonitor flags; view: small_gray(frame) =
    /// (uint8 picture, frame width, frame height) or None.
    #[pyo3(signature = (t, dets, cond=None, view=None))]
    fn update<'py>(
        &mut self,
        py: Python<'py>,
        t: f64,
        dets: PyReadonlyArray2<'py, f32>,
        cond: Option<&Bound<'py, PyDict>>,
        view: Option<(PyReadonlyArray2<'py, u8>, f64, f64)>,
    ) -> PyResult<Bound<'py, PyList>> {
        let shape = dets.shape().to_vec();
        if shape[0] > 0 && shape[1] != 7 {
            return Err(PyValueError::new_err("dets must be an Nx7 float32 array"));
        }
        let arr = dets.as_array();
        let rows: Vec<engine::Det> = (0..shape[0])
            .map(|i| {
                let mut r = [0f32; 7];
                for (j, v) in r.iter_mut().enumerate() {
                    *v = arr[[i, j]];
                }
                r
            })
            .collect();
        let view = match view {
            Some((g, w, h)) => {
                let (gh, gw) = (g.shape()[0], g.shape()[1]);
                Some((g.as_array().iter().cloned().collect::<Vec<u8>>(), gw, gh, w, h))
            }
            None => None,
        };
        let alerts = self.inner.update(t, &rows, flag(cond, "low_light")?, flag(cond, "blurry")?, flag(cond, "shake")?, view);
        let out = PyList::empty(py);
        for a in &alerts {
            out.append(alert_to_py(py, a)?)?;
        }
        Ok(out)
    }

    /// boxes: [(x1, y1, x2, y2, conf, level), ...] from the trained damage model for this frame.
    fn damage_scan<'py>(&mut self, py: Python<'py>, t: f64, boxes: Vec<(f64, f64, f64, f64, f64, i64)>) -> PyResult<Bound<'py, PyList>> {
        let out = PyList::empty(py);
        for a in &self.inner.damage_scan(t, &boxes) {
            out.append(alert_to_py(py, a)?)?;
        }
        Ok(out)
    }

    /// incident: {"ids", "box", "impact", "dmg"?} -> (level 0-4, damage level, impact level, vehicles involved)
    fn severity(&self, incident: &Bound<'_, PyDict>, t: f64) -> PyResult<(i64, i64, i64, usize)> {
        let ids: Vec<i64> = match incident.get_item("ids")? {
            Some(v) => v.extract()?,
            None => vec![],
        };
        let bx: (f64, f64, f64, f64) = incident.get_item("box")?.ok_or_else(|| PyValueError::new_err("incident needs box"))?.extract()?;
        let impact: f64 = incident.get_item("impact")?.ok_or_else(|| PyValueError::new_err("incident needs impact"))?.extract()?;
        let dmg: i64 = match incident.get_item("dmg")? {
            Some(v) => v.extract()?,
            None => 0,
        };
        Ok(self.inner.severity(&ids, &[bx.0, bx.1, bx.2, bx.3], impact, dmg, t))
    }

    fn debris(&self, bx: (f64, f64, f64, f64), t_event: f64) -> Option<i64> {
        self.inner.debris(&[bx.0, bx.1, bx.2, bx.3], t_event)
    }

    /// The notes written since the last call (verified / rejected / damage / relink ...), and clears them.
    fn take_events(&mut self) -> Vec<String> {
        std::mem::take(&mut self.inner.events)
    }

    #[getter]
    fn stats<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let s = &self.inner.stats;
        let d = PyDict::new(py);
        for (k, v) in [
            ("candidates", s.candidates), ("verified", s.verified), ("rejected", s.rejected), ("relinks", s.relinks),
            ("damage", s.damage), ("solo", s.solo), ("ids", s.ids),
        ] {
            d.set_item(k, v)?;
        }
        Ok(d)
    }

    /// This frame's detections without pedestrians (Nx7 float32).
    #[getter]
    fn dets<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyArray2<f32>>> {
        let flat: Vec<f32> = self.inner.dets.iter().flat_map(|d| d.iter().cloned()).collect();
        Ok(PyArray1::from_vec(py, flat).reshape([self.inner.dets.len(), 7])?)
    }

    #[getter]
    fn pending_count(&self) -> usize {
        self.inner.pending.len()
    }

    /// Smoothed damage level of a tracked vehicle (0 when not tracked).
    fn track_damage(&self, tid: i64) -> i64 {
        self.inner.tracks.get(&self.inner.canon(tid)).map_or(0, |t| t.dmg)
    }

    #[setter]
    fn set_rider_cls(&mut self, cls: Option<i64>) {
        self.inner.rider_cls = cls;
    }

    #[setter]
    fn set_two_wheel(&mut self, classes: &Bound<'_, PySet>) -> PyResult<()> {
        self.inner.two_wheel = classes.iter().map(|c| c.extract::<i64>()).collect::<PyResult<_>>()?;
        Ok(())
    }

    #[setter]
    fn set_det_side(&mut self, side: f64) {
        self.inner.det_side = side;
    }
}

/// Medical dispatch priority -> (1 IMMEDIATE / 2 URGENT / 3 CHECK, why).
#[pyfunction]
pub fn triage(kind: &str, vru: bool, level: i64) -> (i64, &'static str) {
    engine::triage(kind, vru, level)
}
