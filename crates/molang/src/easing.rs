//! Easing curves used by Bedrock's `math.ease_*` functions.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EaseKind {
    InQuad,
    OutQuad,
    InOutQuad,
    InCubic,
    OutCubic,
    InOutCubic,
    InQuart,
    OutQuart,
    InOutQuart,
    InQuint,
    OutQuint,
    InOutQuint,
    InSine,
    OutSine,
    InOutSine,
    InExpo,
    OutExpo,
    InOutExpo,
    InCirc,
    OutCirc,
    InOutCirc,
    InBounce,
    OutBounce,
    InOutBounce,
    InBack,
    OutBack,
    InOutBack,
    InElastic,
    OutElastic,
    InOutElastic,
}

impl EaseKind {
    pub fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "ease_in_quad" => Self::InQuad,
            "ease_out_quad" => Self::OutQuad,
            "ease_in_out_quad" => Self::InOutQuad,
            "ease_in_cubic" => Self::InCubic,
            "ease_out_cubic" => Self::OutCubic,
            "ease_in_out_cubic" => Self::InOutCubic,
            "ease_in_quart" => Self::InQuart,
            "ease_out_quart" => Self::OutQuart,
            "ease_in_out_quart" => Self::InOutQuart,
            "ease_in_quint" => Self::InQuint,
            "ease_out_quint" => Self::OutQuint,
            "ease_in_out_quint" => Self::InOutQuint,
            "ease_in_sine" => Self::InSine,
            "ease_out_sine" => Self::OutSine,
            "ease_in_out_sine" => Self::InOutSine,
            "ease_in_expo" => Self::InExpo,
            "ease_out_expo" => Self::OutExpo,
            "ease_in_out_expo" => Self::InOutExpo,
            "ease_in_circ" => Self::InCirc,
            "ease_out_circ" => Self::OutCirc,
            "ease_in_out_circ" => Self::InOutCirc,
            "ease_in_bounce" => Self::InBounce,
            "ease_out_bounce" => Self::OutBounce,
            "ease_in_out_bounce" => Self::InOutBounce,
            "ease_in_back" => Self::InBack,
            "ease_out_back" => Self::OutBack,
            "ease_in_out_back" => Self::InOutBack,
            "ease_in_elastic" => Self::InElastic,
            "ease_out_elastic" => Self::OutElastic,
            "ease_in_out_elastic" => Self::InOutElastic,
            _ => return None,
        })
    }

    pub fn apply_range(self, start: f64, end: f64, t: f64) -> f64 {
        let delta = end - start;
        match self {
            Self::InOutElastic => {
                if t == 0.0 {
                    start
                } else if 2.0 * t == 2.0 {
                    start + delta
                } else {
                    let v = 2.0 * t - 1.0;
                    let s = (((v - 0.075) * std::f64::consts::TAU) / 0.3).sin();
                    if 2.0 * t < 1.0 {
                        start - 0.5 * delta * 2.0_f64.powf(10.0 * v) * s
                    } else {
                        start + (0.5 * delta * 2.0_f64.powf(-10.0 * v) * s + delta)
                    }
                }
            }
            _ => start + delta * self.apply(t),
        }
    }

    pub fn apply(self, t: f64) -> f64 {
        match self {
            Self::InQuad => t * t,
            Self::OutQuad => t * (2.0 - t),
            Self::InOutQuad => {
                if t < 0.5 {
                    2.0 * t * t
                } else {
                    -1.0 + (4.0 - 2.0 * t) * t
                }
            }
            Self::InCubic => t * t * t,
            Self::OutCubic => {
                let t1 = t - 1.0;
                t1 * t1 * t1 + 1.0
            }
            Self::InOutCubic => {
                if t < 0.5 {
                    4.0 * t * t * t
                } else {
                    let t1 = 2.0 * t - 2.0;
                    (t1 * t1 * t1 + 2.0) / 2.0
                }
            }
            Self::InQuart => t * t * t * t,
            Self::OutQuart => {
                let t1 = t - 1.0;
                1.0 - t1 * t1 * t1 * t1
            }
            Self::InOutQuart => {
                if t < 0.5 {
                    8.0 * t * t * t * t
                } else {
                    let t1 = t - 1.0;
                    1.0 - 8.0 * t1 * t1 * t1 * t1
                }
            }
            Self::InQuint => t * t * t * t * t,
            Self::OutQuint => {
                let t1 = t - 1.0;
                t1 * t1 * t1 * t1 * t1 + 1.0
            }
            Self::InOutQuint => {
                if t < 0.5 {
                    16.0 * t * t * t * t * t
                } else {
                    let t1 = 2.0 * t - 2.0;
                    (t1 * t1 * t1 * t1 * t1 + 2.0) / 2.0
                }
            }
            Self::InSine => 1.0 - (t * std::f64::consts::FRAC_PI_2).cos(),
            Self::OutSine => (t * std::f64::consts::FRAC_PI_2).sin(),
            Self::InOutSine => -0.5 * ((std::f64::consts::PI * t).cos() - 1.0),
            Self::InExpo => 2.0_f64.powf(10.0 * (t - 1.0)),
            Self::OutExpo => 1.0 - 2.0_f64.powf(-10.0 * t),
            Self::InOutExpo => {
                if t < 0.5 {
                    2.0_f64.powf(20.0 * t - 10.0) / 2.0
                } else {
                    (2.0 - 2.0_f64.powf(-20.0 * t + 10.0)) / 2.0
                }
            }
            Self::InCirc => 1.0 - (1.0 - t * t).sqrt(),
            Self::OutCirc => {
                let t1 = t - 1.0;
                (1.0 - t1 * t1).sqrt()
            }
            Self::InOutCirc => {
                if t < 0.5 {
                    (1.0 - (1.0 - 4.0 * t * t).sqrt()) / 2.0
                } else {
                    let t1 = -2.0 * t + 2.0;
                    ((1.0 - t1 * t1).sqrt() + 1.0) / 2.0
                }
            }
            Self::OutBounce => ease_out_bounce(t),
            Self::InBounce => 1.0 - ease_out_bounce(1.0 - t),
            Self::InOutBounce => {
                if t < 0.5 {
                    (1.0 - ease_out_bounce(1.0 - 2.0 * t)) / 2.0
                } else {
                    (1.0 + ease_out_bounce(2.0 * t - 1.0)) / 2.0
                }
            }
            Self::InBack => {
                const C: f64 = 1.70158;
                (C + 1.0) * t * t * t - C * t * t
            }
            Self::OutBack => {
                const C: f64 = 1.70158;
                let t1 = t - 1.0;
                1.0 + (C + 1.0) * t1 * t1 * t1 + C * t1 * t1
            }
            Self::InOutBack => {
                const C: f64 = 1.70158 * 1.525;
                if t < 0.5 {
                    ((2.0 * t).powi(2) * (((C + 1.0) * 2.0 * t) - C)) / 2.0
                } else {
                    let t1 = 2.0 * t - 2.0;
                    ((t1 * t1 * (((C + 1.0) * t1) + C)) + 2.0) / 2.0
                }
            }
            Self::InElastic => ease_in_elastic(t),
            Self::OutElastic => ease_out_elastic(t),
            Self::InOutElastic => self.apply_range(0.0, 1.0, t),
        }
    }
}

fn ease_out_bounce(t: f64) -> f64 {
    const N1: f64 = 7.5625;
    const D1: f64 = 2.75;
    if t < 1.0 / D1 {
        N1 * t * t
    } else if t < 2.0 / D1 {
        let t = t - 1.5 / D1;
        N1 * t * t + 0.75
    } else if t < 2.5 / D1 {
        let t = t - 2.25 / D1;
        N1 * t * t + 0.9375
    } else {
        let t = t - 2.625 / D1;
        N1 * t * t + 0.984375
    }
}

fn ease_in_elastic(t: f64) -> f64 {
    if t == 0.0 || t == 1.0 {
        return t;
    }
    -(2.0_f64.powf(10.0 * t - 10.0)) * ((t * 10.0 - 10.75) * std::f64::consts::TAU / 3.0).sin()
}

fn ease_out_elastic(t: f64) -> f64 {
    if t == 0.0 || t == 1.0 {
        return t;
    }
    2.0_f64.powf(-10.0 * t) * ((t * 10.0 - 0.75) * std::f64::consts::TAU / 3.0).sin() + 1.0
}
