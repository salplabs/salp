//! Lets the macOS window render at the display's full refresh rate.
//!
//! WebKit holds pages near 60 fps on faster displays (ProMotion, 120 Hz and up)
//! unless a preference is off. Only private API reaches that preference, so each
//! step is checked first and a WebKit without it keeps the 60 fps default.

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{msg_send, sel, ClassType, MainThreadMarker};
use objc2_foundation::{NSArray, NSObjectProtocol, NSString};
use objc2_web_kit::{WKPreferences, WKWebViewConfiguration};

const NEAR_60_FPS: &str = "PreferPageRenderingUpdatesNear60FPSEnabled";

/// A web view configuration without the 60 fps limit. It must be set before the
/// web view exists: a running page only picks its frame rate up again when, for
/// example, the window moves to another display.
pub(crate) fn full_rate_configuration() -> Option<Retained<WKWebViewConfiguration>> {
    let mtm = MainThreadMarker::new()?;
    // SAFETY: a plain constructor and getter, called on the main thread.
    let (configuration, preferences) = unsafe {
        let configuration = WKWebViewConfiguration::new(mtm);
        let preferences = configuration.preferences();
        (configuration, preferences)
    };
    if !allow_full_rate(&preferences) {
        log::warn!("This WebKit has no refresh rate preference; rendering stays near 60 fps");
        return None;
    }
    Some(configuration)
}

fn allow_full_rate(preferences: &WKPreferences) -> bool {
    let class: &AnyClass = WKPreferences::class();
    if !class.metaclass().responds_to(sel!(_features))
        || !preferences.respondsToSelector(sel!(_setEnabled:forFeature:))
    {
        return false;
    }
    // SAFETY: both selectors exist (checked above). `_features` returns an array
    // of `_WKFeature`, whose `key` is a string.
    unsafe {
        let features: Retained<NSArray<AnyObject>> = msg_send![class, _features];
        for feature in &features {
            let key: Retained<NSString> = msg_send![&*feature, key];
            if key.to_string() == NEAR_60_FPS {
                let _: () = msg_send![preferences, _setEnabled: false, forFeature: &*feature];
                return true;
            }
        }
    }
    false
}
