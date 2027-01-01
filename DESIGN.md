---
name: UAS
description: 'A local workspace for asking questions, reviewing changes and running tasks.'
colors:
  background: '#faf9f5'
  sidebar: '#f3f1ea'
  card: '#ffffff'
  muted: '#eceae1'
  border: '#e3e0d5'
  border-strong: '#d3cfc2'
  foreground: '#1f1e1d'
  muted-foreground: '#5c5b56'
  faint: '#67665f'
  primary: '#ad5234'
  primary-foreground: '#ffffff'
  ok: '#2f6b3f'
  warn: '#8a5300'
  destructive: '#b3261e'
  dark-background: '#16171c'
  dark-sidebar: '#111216'
  dark-card: '#1d1e24'
  dark-muted: '#25262e'
  dark-border: '#2b2c34'
  dark-border-strong: '#383a44'
  dark-foreground: '#ececef'
  dark-muted-foreground: '#a3a4ae'
  dark-faint: '#8f909b'
  dark-primary: '#d97757'
  dark-primary-foreground: '#16171c'
  dark-ok: '#7fcf95'
  dark-warn: '#e7b35f'
  dark-destructive: '#ff8a80'
  notch-background: '#000000'
  notch-sidebar: '#000000'
  notch-card: '#1a1a1a'
  notch-muted: '#25262e'
  notch-border: '#2b2c34'
  notch-border-strong: '#383a44'
  notch-foreground: '#f2f2f2'
  notch-muted-foreground: '#9a9a9a'
  notch-faint: '#8f909b'
  notch-primary: '#d97757'
  notch-primary-foreground: '#000000'
  notch-ok: '#7fcf95'
  notch-warn: '#e7b35f'
  notch-destructive: '#ff8a80'
typography:
  body:
    fontFamily: "'Onest', system-ui, sans-serif"
    fontSize: '15px'
    fontWeight: 400
    lineHeight: 1.55
  page-name:
    fontFamily: "'Onest', system-ui, sans-serif"
    fontSize: '15px'
    fontWeight: 600
  greeting:
    fontFamily: "'Source Serif 4', Georgia, serif"
    fontSize: '40px'
    fontWeight: 400
    lineHeight: 1.2
  display:
    fontFamily: "'Source Serif 4', Georgia, serif"
    fontSize: '56px'
    fontWeight: 400
    lineHeight: 1.15
---

# UAS design

Start with the user's task. Keep the next action visible, show what will change and keep the decision beside the evidence. Show real state from the service. Use a dash for unavailable measurements.

## Colour and surfaces

The dashboard defines the palette in [styles.css](dashboard/src/styles.css). The light theme is the default. The `.dark` and `.notch` classes belong on the document element. The static [site stylesheet](site/styles.css) carries the same light tokens and local font faces.

| Token | Light | Dark | Notch |
| --- | --- | --- | --- |
| `--background` | `#faf9f5` | `#16171c` | `#000000` |
| `--sidebar` | `#f3f1ea` | `#111216` | `#000000` |
| `--card` | `#ffffff` | `#1d1e24` | `#1a1a1a` |
| `--muted` | `#eceae1` | `#25262e` | `#25262e` |
| `--border` | `#e3e0d5` | `#2b2c34` | `#2b2c34` |
| `--border-strong` | `#d3cfc2` | `#383a44` | `#383a44` |
| `--foreground` | `#1f1e1d` | `#ececef` | `#f2f2f2` |
| `--muted-foreground` | `#5c5b56` | `#a3a4ae` | `#9a9a9a` |
| `--faint` | `#67665f` | `#8f909b` | `#8f909b` |
| `--primary` | `#ad5234` | `#d97757` | `#d97757` |
| `--primary-foreground` | `#ffffff` | `#16171c` | `#000000` |
| `--ok` | `#2f6b3f` | `#7fcf95` | `#7fcf95` |
| `--warn` | `#8a5300` | `#e7b35f` | `#e7b35f` |
| `--destructive` | `#b3261e` | `#ff8a80` | `#ff8a80` |

Use the clay fill for the main action, such as Send, Allow or Install UAS. Put `--primary-foreground` on that fill. Use the foreground tokens for text, including selected and muted rows. Pair status colour with a label or a distinct mark. The contrast test checks text against the page, sidebar, card and muted surface in every theme.

Use flat, opaque surfaces. Only the composer, floating menus, popovers, dialogs and recording frame use `--shadow-float`. Dark surfaces use a stronger border and no shadow. Avoid gradients, glass, blur and purely decorative marks.

## The fox

The fox is optional: `fox` in the settings is off until the user turns it on, in Settings or with `/fox`. The settings of the installer turn it on. The app and the terminal share the setting and the mood (`src/control/chat/mood.ts`).

- It shows a state and never replaces the words for it. Screen readers skip it. The poses are ready, working, asks you, done (2 seconds), problem and asleep (after 5 quiet minutes).
- It is black in the light theme and grey in the dark theme and the terminal. Amber eyes mean that UAS asks. A red nose means a problem. It has no other colours.
- It has a row of its own on the edge of the composer or the question, so it covers no text and takes no clicks. It hides when the space is needed. It moves only when the pose changes.
- In the terminal the body shows at the start and in the side panel. With fewer rows only the head shows, and in a small window or without colours one line, such as `◣• •◢`.

The terminal uses the UAS logo with black, grey and white. Red, amber and green only say how something is.

## Type and controls

- Use locally bundled Onest at weights 400, 500 and 600. Body text is 15px with 1.55 line height. Use 14px for controls, 13px for supporting text and 15px semibold for page titles. The clock uses tabular figures.
- Use Source Serif 4 at weight 400 for the 40px greeting, 32px sign-in titles and landing headings. The landing headline is 56px on desktop and 36px on phones.
- Use the system monospace stack for code, commands, file paths, diffs and terminal output. Keep file content and commands left to right.
- Use Lucide at 16px with 1.75px strokes for navigation, controls and status. Give icon buttons accessible names. Icons start muted and take the foreground colour on hover or selection.
- Space elements in steps of 4, 8, 12, 16, 24, 32, 48 and 64px. The base radius is 10px. Use 6px for list rows, 8px for controls and chips, 12px for cards, 16px for user messages and 20px for the composer.
- Use 150ms ease-out for hover and opening controls, 200ms for panels. Respect reduced motion. RunCheck uses a dashed ring for queued work, a moving arc while running, a check for success and a cross for failure.

## Working in UAS

The 272px sidebar holds navigation, pinned and recent chats, connection state, clock, theme and guides. It collapses to 56px and remembers the choice in `uas-sidebar`. Below 900px the header opens a drawer. The 48px header holds the title, tabs, actions and live state. A 36px bar links to approvals in other chats.

Chat uses a centred column up to 720px wide. Suggestions fill the composer and leave sending to the user. The text area grows from two to eight lines. Keep attachments and permission mode together. Group model search, context and the 32px Send or Stop button at the other end. Show chat context and cost separately from the service's token totals.

Group file reads and searches by turn. Fold finished reasoning. Put commands, changes and decisions in tool cards. Scroll long diffs inside the card so Deny, Always allow and Allow stay visible. Keep and Undo stay next to the file change. Render answers through the dashboard's Markdown component.

List pages use full-width 40px rows, 36px group headings, muted descriptions and quiet actions. Let content wrap on phones. Details open in a 420px right sheet. Discover in the Store is a centred column up to 992px wide: search, category buttons, a row of cards for the popular entries, then one plain list for each category with its icon and name beside it. An entry shows its logo in one colour. A logo from the web is grey on a light tile. Without a logo: the first letter. Providers follow the same rule in Settings, Models and the model menu. The Add button covers the whole entry. The Store shows source, licence, signature, permissions and scan results in a 560px dialog before installation. Status puts problems and their fixes above the summary.

Settings groups use a centred 720px column with controls on the right. Company sign-in uses a 560px frame. There is no setup screen: UAS opens in the chat, and the model menu adds a model. Never reuse a spent installation approval.

The notch uses a black bar with 18px lower corners, a 16px panel radius and 13px text. Keep the camera area clear. Reuse the chat decision controls. Show enabled quick ask, alert, limit and machine readings from the service.

## Language and access

Keep app messages on one line and within twelve English words. Add each key in all 17 locales. Keep English names used by assistive technology and tests. Support keyboard navigation, visible focus, Escape to dismiss overlays and a mirrored Arabic layout. Preserve the direction of typed text and keyboard shortcuts.

## Screens and recording

The [desktop](docs/screenshots/desktop.png), [phone](docs/screenshots/phone.png), [dark](docs/screenshots/dark.png) and [Arabic](docs/screenshots/arabic.png) screens show the real app and service with example recipes and a scripted model. `node site/record/record.mjs` makes them, together with the recording.

The landing page is plain HTML and CSS. Keep its recording directly below the hero. Timed notes sit beside it on desktop and below it on phones. After changing the recorded flows, run `node site/record/record.mjs` against a compiled app and sync `data-at` and `data-phone` with `site/media/job.json`. Keep the disclosure about scripted answers visible.
