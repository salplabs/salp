//! Built-in `math.*` functions bound at parse time.

use crate::easing::EaseKind;
use crate::MolangValue;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathBuiltin {
    Pi,
    Abs,
    Ceil,
    Floor,
    Round,
    Trunc,
    Sqrt,
    Exp,
    Ln,
    Pow,
    Min,
    Max,
    Clamp,
    Mod,
    Sin,
    Cos,
    Asin,
    Acos,
    Atan,
    Atan2,
    Lerp,
    LerpRotate,
    HermiteBlend,
    MinAngle,
    Random,
    RandomInteger,
    DieRoll,
    DieRollInteger,
    Sign,
    CopySign,
    InverseLerp,
    Ease(EaseKind),
}

impl MathBuiltin {
    pub fn name(self) -> &'static str {
        match self {
            Self::Pi => "pi",
            Self::Abs => "abs",
            Self::Ceil => "ceil",
            Self::Floor => "floor",
            Self::Round => "round",
            Self::Trunc => "trunc",
            Self::Sqrt => "sqrt",
            Self::Exp => "exp",
            Self::Ln => "ln",
            Self::Pow => "pow",
            Self::Min => "min",
            Self::Max => "max",
            Self::Clamp => "clamp",
            Self::Mod => "mod",
            Self::Sin => "sin",
            Self::Cos => "cos",
            Self::Asin => "asin",
            Self::Acos => "acos",
            Self::Atan => "atan",
            Self::Atan2 => "atan2",
            Self::Lerp => "lerp",
            Self::LerpRotate => "lerp_rotate",
            Self::HermiteBlend => "hermite_blend",
            Self::MinAngle => "min_angle",
            Self::Random => "random",
            Self::RandomInteger => "random_integer",
            Self::DieRoll => "die_roll",
            Self::DieRollInteger => "die_roll_integer",
            Self::Sign => "sign",
            Self::CopySign => "copy_sign",
            Self::InverseLerp => "inverse_lerp",
            Self::Ease(kind) => match kind {
                EaseKind::InQuad => "ease_in_quad",
                EaseKind::OutQuad => "ease_out_quad",
                EaseKind::InOutQuad => "ease_in_out_quad",
                EaseKind::InCubic => "ease_in_cubic",
                EaseKind::OutCubic => "ease_out_cubic",
                EaseKind::InOutCubic => "ease_in_out_cubic",
                EaseKind::InQuart => "ease_in_quart",
                EaseKind::OutQuart => "ease_out_quart",
                EaseKind::InOutQuart => "ease_in_out_quart",
                EaseKind::InQuint => "ease_in_quint",
                EaseKind::OutQuint => "ease_out_quint",
                EaseKind::InOutQuint => "ease_in_out_quint",
                EaseKind::InSine => "ease_in_sine",
                EaseKind::OutSine => "ease_out_sine",
                EaseKind::InOutSine => "ease_in_out_sine",
                EaseKind::InExpo => "ease_in_expo",
                EaseKind::OutExpo => "ease_out_expo",
                EaseKind::InOutExpo => "ease_in_out_expo",
                EaseKind::InCirc => "ease_in_circ",
                EaseKind::OutCirc => "ease_out_circ",
                EaseKind::InOutCirc => "ease_in_out_circ",
                EaseKind::InBounce => "ease_in_bounce",
                EaseKind::OutBounce => "ease_out_bounce",
                EaseKind::InOutBounce => "ease_in_out_bounce",
                EaseKind::InBack => "ease_in_back",
                EaseKind::OutBack => "ease_out_back",
                EaseKind::InOutBack => "ease_in_out_back",
                EaseKind::InElastic => "ease_in_elastic",
                EaseKind::OutElastic => "ease_out_elastic",
                EaseKind::InOutElastic => "ease_in_out_elastic",
            },
        }
    }

    pub fn from_path<S: AsRef<str>>(path: &[S]) -> Option<Self> {
        let [head, member] = path else { return None };
        Self::from_segments(head.as_ref(), member.as_ref())
    }
    pub(crate) fn from_name_path(path: crate::ast::Path<'_>) -> Option<Self> {
        if path.len() != 2 {
            return None;
        }
        Self::from_segments(path.first()?, path.get(1)?)
    }
    fn from_segments(head: &str, member: &str) -> Option<Self> {
        if !head.eq_ignore_ascii_case("math") {
            return None;
        }
        let name = if member.bytes().any(|b| b.is_ascii_uppercase()) {
            std::borrow::Cow::Owned(member.to_ascii_lowercase())
        } else {
            std::borrow::Cow::Borrowed(member)
        };
        if let Some(kind) = EaseKind::from_name(&name) {
            return Some(Self::Ease(kind));
        }
        Some(match name.as_ref() {
            "pi" => Self::Pi,
            "abs" => Self::Abs,
            "ceil" => Self::Ceil,
            "floor" => Self::Floor,
            "round" => Self::Round,
            "trunc" => Self::Trunc,
            "sqrt" => Self::Sqrt,
            "exp" => Self::Exp,
            "ln" => Self::Ln,
            "pow" => Self::Pow,
            "min" => Self::Min,
            "max" => Self::Max,
            "clamp" => Self::Clamp,
            "mod" => Self::Mod,
            "sin" => Self::Sin,
            "cos" => Self::Cos,
            "asin" => Self::Asin,
            "acos" => Self::Acos,
            "atan" => Self::Atan,
            "atan2" => Self::Atan2,
            "lerp" => Self::Lerp,
            "lerp_rotate" | "lerprotate" => Self::LerpRotate,
            "hermite_blend" => Self::HermiteBlend,
            "min_angle" => Self::MinAngle,
            "random" => Self::Random,
            "random_integer" => Self::RandomInteger,
            "die_roll" => Self::DieRoll,
            "die_roll_integer" => Self::DieRollInteger,
            "sign" => Self::Sign,
            "copy_sign" => Self::CopySign,
            "inverse_lerp" => Self::InverseLerp,
            _ => return None,
        })
    }

    /// Random functions depend on runtime RNG state even with constant arguments.
    pub(crate) fn is_deterministic(self) -> bool {
        !matches!(
            self,
            Self::Random | Self::RandomInteger | Self::DieRoll | Self::DieRollInteger
        )
    }

    pub fn eval(self, args: &[MolangValue]) -> MolangValue {
        let a = |i: usize| args.get(i).map(MolangValue::number).unwrap_or(0.0);
        let n = match self {
            Self::Pi => std::f64::consts::PI,
            Self::Abs => a(0).abs(),
            Self::Ceil => a(0).ceil(),
            Self::Floor => a(0).floor(),
            Self::Round => a(0).round(),
            Self::Trunc => a(0).trunc(),
            Self::Sqrt => a(0).sqrt(),
            Self::Exp => a(0).exp(),
            Self::Ln => a(0).ln(),
            Self::Pow => a(0).powf(a(1)),
            Self::Min => args
                .iter()
                .map(MolangValue::number)
                .fold(f64::INFINITY, f64::min),
            Self::Max => args
                .iter()
                .map(MolangValue::number)
                .fold(f64::NEG_INFINITY, f64::max),
            Self::Clamp => clamp_molang(a(0), a(1), a(2)),
            Self::Mod => a(0) % a(1),
            Self::Sin => a(0).to_radians().sin(),
            Self::Cos => a(0).to_radians().cos(),
            Self::Asin => a(0).asin().to_degrees(),
            Self::Acos => a(0).acos().to_degrees(),
            Self::Atan => a(0).atan().to_degrees(),
            Self::Atan2 => a(0).atan2(a(1)).to_degrees(),
            Self::Lerp => a(0) + (a(1) - a(0)) * a(2).clamp(0.0, 1.0),
            Self::LerpRotate => lerp_rotate(a(0), a(1), a(2)),
            Self::HermiteBlend => 3.0 * a(0).powi(2) - 2.0 * a(0).powi(3),
            Self::MinAngle => min_angle(a(0)),
            Self::Random => a(0) + random_unit() * (a(1) - a(0)),
            Self::RandomInteger => js_round(a(0) + random_unit() * (a(1) - a(0))),
            Self::DieRoll => {
                let count = roll_count(a(0));
                (0..count)
                    .map(|_| a(1) + random_unit() * (a(2) - a(1)))
                    .sum()
            }
            Self::DieRollInteger => {
                let count = roll_count(a(0));
                (0..count)
                    .map(|_| js_round(a(1) + random_unit() * (a(2) - a(1))))
                    .sum()
            }
            Self::Sign => {
                let value = a(0);
                if value == 0.0 {
                    0.0
                } else if value.is_sign_positive() {
                    1.0
                } else {
                    -1.0
                }
            }
            Self::CopySign => a(0).abs() * js_sign(a(1)),
            Self::InverseLerp => {
                let start = a(0);
                let end = a(1);
                let value = a(2);
                if start == end {
                    0.0
                } else {
                    (value - start) / (end - start)
                }
            }
            Self::Ease(kind) => {
                let start = a(0);
                let end = a(1);
                let amount = kind.apply(a(2));
                start + (end - start) * amount
            }
        };
        n.into()
    }
}

fn js_sign(value: f64) -> f64 {
    if value == 0.0 {
        0.0
    } else if value.is_sign_positive() {
        1.0
    } else {
        -1.0
    }
}

fn min_angle(value: f64) -> f64 {
    ((value + 180.0).rem_euclid(360.0)) - 180.0
}

fn random_unit() -> f64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static STATE: AtomicU64 = AtomicU64::new(0x9e37_79b9_7f4a_7c15);
    let mut current = STATE.load(Ordering::Relaxed);
    loop {
        let mut next = current;
        next ^= next << 7;
        next ^= next >> 9;
        next ^= next << 8;
        match STATE.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return (next as f64) / (u64::MAX as f64),
            Err(observed) => current = observed,
        }
    }
}

fn lerp_rotate(mut start: f64, mut end: f64, amount: f64) -> f64 {
    let radify = |value: f64| (value + 180.0).rem_euclid(360.0);
    start = radify(start);
    end = radify(end);
    if start > end {
        std::mem::swap(&mut start, &mut end);
    }
    if end - start > 180.0 {
        radify(end + amount * (360.0 - (end - start)))
    } else {
        start + amount * (end - start)
    }
}

fn clamp_molang(value: f64, min: f64, max: f64) -> f64 {
    if value.is_nan() {
        min
    } else if value > max {
        max
    } else if value < min {
        min
    } else {
        value
    }
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn roll_count(value: f64) -> usize {
    if !value.is_finite() || value <= 0.0 {
        0
    } else {
        value.ceil().min(1024.0) as usize
    }
}
