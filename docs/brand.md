# Brand notes

VesselTwin for Signal K is part of the VesselTwin family, with VesselTwin (the boat record) and
VesselStack (open-source monitoring on a boat computer). The family shares one brand system. This
page holds the parts a contributor to this plugin needs.

## Names

- **VesselTwin for Signal K** is the public name everywhere outside a Signal K server.
- Inside the Signal K admin UI and Webapps list the label is **VesselTwin**, because the context
  already says Signal K. `signalk.displayName` stays `VesselTwin`.
- `signalk-vesseltwin` appears only in code, paths and install commands.
- **Signal K** is two words. `signalk` only in code.

## Lines

- Family: "Know your boat."
- This plugin: "Know when service is due without copying engine hours by hand."

## Wording

- Say "selected readings". Do not say "sync", "live", "automatic" or "telemetry".
- Paired, sending, queued and accepted are four different states. Use the exact one.
- Use the privacy statement as written: "The plugin never reads or sends position, tracks, MMSI,
  callsign, vessel or crew names, free text, or AIS data."
- Sentence case for headings and buttons. No exclamation marks.

## Colours and type

The web app in `web/` and `public/style.css` currently uses its own neutral palette. When it is next
restyled, use the family values below through CSS variables, never as raw values in rules, and keep
every text and control pair at WCAG 2.2 AA contrast in both themes.

| Role                  | Light     | Dark      |
| --------------------- | --------- | --------- |
| Page background       | `#F4F8FA` | `#0A1826` |
| Card                  | `#FFFFFF` | `#10253A` |
| Text                  | `#0A2341` | `#EAF2F6` |
| Muted text            | `#526778` | `#B3C5D0` |
| Control border        | `#778B9B` | `#7892A5` |
| Buttons, links, focus | `#005C78` | `#72C6CE` |
| OK                    | `#1E6F45` | `#78C99B` |
| Warning               | `#8A6218` | `#E5BD68` |
| Danger                | `#B3382E` | `#F08A80` |

Buttons, links and the focus ring use the family's interface teal: `#005C78` with white button text
in the light theme, and `#4AAEBE` buttons with `#0A1826` text plus `#72C6CE` links and focus in the
dark theme. This replaces the current blue accent and amber focus when the web app is restyled.

Typefaces are Archivo for headings, Public Sans for text and IBM Plex Mono for readings and codes,
with system fallbacks. The plugin makes no external font requests.

## Icon

`public/icon.png` is the current icon. A new family icon (the VesselTwin boat with a buoy beside it)
is adopted and will replace it in a later change. Do not redraw, recolour or generate an icon.
