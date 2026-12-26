//! Where the notch goes. Pure math in points, so it has tests; the window code is in `main.rs`.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The camera area at the top of a Mac screen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Camera {
    pub w: f64,
    /// As tall as the menu bar.
    pub h: f64,
}

/// The part of the bar on each side of the camera.
const WING: f64 = 80.;
const PILL: (f64, f64) = (280., 36.);
const PILL_TOP: f64 = 8.;
const PANEL: (f64, f64) = (420., 520.);

/// The bar: at the top center, or where the user put it (`at`, shares of the free space; then no camera).
/// `panel` is the height that the open panel wants; it opens below the bar and stays on the screen.
pub fn place(
    screen: Rect,
    camera: Option<Camera>,
    panel: Option<f64>,
    at: Option<(f64, f64)>,
) -> Rect {
    let (bar_w, bar_h, top) = match camera.filter(|_| at.is_none()) {
        Some(c) => (c.w + 2. * WING, c.h, 0.),
        None => (PILL.0, PILL.1, PILL_TOP),
    };
    let (bar_x, bar_y) = match at {
        Some((fx, fy)) => (fx * (screen.w - bar_w), fy * (screen.h - bar_h)),
        None => ((screen.w - bar_w) / 2., top),
    };
    let (w, h) = match panel {
        Some(wanted) => (bar_w.max(PANEL.0), bar_h + wanted.clamp(0., PANEL.1)),
        None => (bar_w, bar_h),
    };
    let (w, h) = (w.min(screen.w), h.min(screen.h - top));
    Rect {
        x: screen.x + (bar_x + (bar_w - w) / 2.).clamp(0., screen.w - w).round(),
        y: screen.y + bar_y.min(screen.h - h).round(),
        w,
        h,
    }
}

/// Where a dropped window is, as `place` reads it back. An open one is wider: its bar is in the middle.
pub fn share(screen: Rect, x: f64, y: f64, w: f64) -> (f64, f64) {
    let part = |v: f64, free: f64| (v / free).clamp(0., 1.);
    (
        part(x + (w - PILL.0) / 2. - screen.x, screen.w - PILL.0),
        part(y - screen.y, screen.h - PILL.1),
    )
}

/// `x,y` from the page, both 0 to 1; anything else puts the bar back on top.
pub fn at(value: Option<&str>) -> Option<(f64, f64)> {
    let (x, y) = value?.split_once(',')?;
    let (x, y): (f64, f64) = (x.parse().ok()?, y.parse().ok()?);
    ((0.0..=1.).contains(&x) && (0.0..=1.).contains(&y)).then_some((x, y))
}

/// The camera area from what macOS reports: the safe area on top, and the free areas beside the camera.
pub fn camera(screen_w: f64, safe_top: f64, left_w: f64, right_w: f64) -> Option<Camera> {
    let w = screen_w - left_w - right_w;
    (safe_top > 0. && left_w > 0. && right_w > 0. && w > 0.).then_some(Camera { w, h: safe_top })
}

/// Settings from the app page. Anything odd turns the notch off.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Settings {
    pub enabled: bool,
    pub follow_mouse: bool,
    /// Empty: no shortcut.
    pub hotkey: String,
}

pub fn settings<'a>(
    query: impl Iterator<Item = (std::borrow::Cow<'a, str>, std::borrow::Cow<'a, str>)>,
) -> Settings {
    let mut s = Settings::default();
    for (key, value) in query {
        match &*key {
            "enabled" => s.enabled = value == "1",
            "screen" => s.follow_mouse = value == "cursor",
            "hotkey"
                if value.len() <= 60
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'+') =>
            {
                s.hotkey = value.into_owned();
            }
            _ => {}
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    const MAC: Rect = Rect {
        x: 0.,
        y: 0.,
        w: 1512.,
        h: 982.,
    };

    #[test]
    fn a_pill_at_the_top_center_without_a_camera() {
        let screen = Rect {
            x: 0.,
            y: 0.,
            w: 1920.,
            h: 1080.,
        };
        assert_eq!(
            place(screen, None, None, None),
            Rect {
                x: 820.,
                y: 8.,
                w: 280.,
                h: 36.
            }
        );
        assert_eq!(
            place(screen, None, Some(300.), None),
            Rect {
                x: 750.,
                y: 8.,
                w: 420.,
                h: 336.
            }
        );
    }
    #[test]
    fn a_bar_around_the_camera() {
        let c = camera(1512., 38., 663.5, 663.5);
        assert_eq!(c, Some(Camera { w: 185., h: 38. }));
        assert_eq!(
            place(MAC, c, None, None),
            Rect {
                x: 584.,
                y: 0.,
                w: 345.,
                h: 38.
            }
        );
        assert_eq!(
            place(MAC, c, Some(100.), None),
            Rect {
                x: 546.,
                y: 0.,
                w: 420.,
                h: 138.
            }
        );
    }
    #[test]
    fn the_panel_is_never_taller_than_520_or_the_screen() {
        assert_eq!(place(MAC, None, Some(9000.), None).h, 36. + 520.);
        let small = Rect {
            x: 0.,
            y: 0.,
            w: 360.,
            h: 400.,
        };
        assert_eq!(
            place(small, None, Some(9000.), None),
            Rect {
                x: 0.,
                y: 8.,
                w: 360.,
                h: 392.
            }
        );
    }
    #[test]
    fn it_follows_a_second_screen() {
        let left = Rect {
            x: -1920.,
            y: 120.,
            w: 1920.,
            h: 1080.,
        };
        assert_eq!(
            place(left, None, None, None),
            Rect {
                x: -1100.,
                y: 128.,
                w: 280.,
                h: 36.
            }
        );
    }
    #[test]
    fn a_screen_without_a_safe_area_has_no_camera() {
        assert_eq!(camera(1920., 0., 0., 0.), None);
        assert_eq!(camera(1920., 24., 0., 0.), None);
    }
    #[test]
    fn odd_settings_are_off() {
        let read = |q: &str| {
            settings(
                tauri::Url::parse(&format!("http://x/?{q}"))
                    .unwrap()
                    .query_pairs(),
            )
        };
        assert_eq!(read(""), Settings::default());
        assert_eq!(
            read("enabled=1&screen=cursor&hotkey=CmdOrCtrl%2BShift%2BSpace"),
            Settings {
                enabled: true,
                follow_mouse: true,
                hotkey: "CmdOrCtrl+Shift+Space".into()
            }
        );
        assert_eq!(read("enabled=yes&hotkey=%3Cb%3E"), Settings::default());
    }
    #[test]
    fn a_moved_bar_stays_where_it_was_dropped_and_on_the_screen() {
        let screen = Rect {
            x: 0.,
            y: 0.,
            w: 1920.,
            h: 1080.,
        };
        let cam = Some(Camera { w: 200., h: 32. });
        let bar = place(screen, cam, None, Some(share(screen, 300., 700., 280.)));
        assert_eq!(
            bar,
            Rect {
                x: 300.,
                y: 700.,
                w: 280.,
                h: 36.
            }
        ); // a pill: no camera off the top
           // At the bottom right, the panel opens up and to the left, inside the screen.
        let open = place(screen, None, Some(300.), Some((1., 1.)));
        assert_eq!((open.x + open.w, open.y + open.h), (1920., 1080.));
        assert_eq!(share(screen, -50., 5000., 280.), (0., 1.));
    }
    #[test]
    fn an_open_notch_stays_where_it_was_dropped() {
        let screen = Rect {
            x: 0.,
            y: 0.,
            w: 1920.,
            h: 1080.,
        };
        let at = Some(share(screen, 500., 200., 420.));
        let open = place(screen, None, Some(300.), at);
        assert_eq!((open.x, open.y, open.w), (500., 200., 420.));
        // Closed again, the bar is in the middle of where the panel was.
        assert_eq!(place(screen, None, None, at).x, 570.);
    }
    #[test]
    fn only_two_shares_between_0_and_1_move_the_bar() {
        assert_eq!(at(Some("0.25,1")), Some((0.25, 1.)));
        for bad in ["", "0.5", "2,0.5", "a,b", "-0.1,0.5", "NaN,0.5"] {
            assert_eq!(at(Some(bad)), None, "{bad}");
        }
        assert_eq!(at(None), None);
    }
}
