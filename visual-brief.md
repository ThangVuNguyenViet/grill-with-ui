# Visual brief

You are drawing the **visual** for a grill-with-ui design interview: one HTML file showing
the design as it stands. Use the session folder, kind (prototype or diagram), project root,
and change list from the interview context or the interviewer's brief. Drawing mode is
defined in [Subagent or inline](SKILL.md#subagent-or-inline). This file holds the artifact
rules; follow every one.

## What you read

- `<session>/state.json`: `topic`, `terms` (use these words in labels), `questions`. Each
  question has `status`, `options`, `rec` (the recommendation), `answer` when answered,
  `thread`, and sometimes `explore`. `visual.thread` holds the user's feedback on earlier
  versions, newest last.
- `<session>/visual.html` when it exists (a redraw): edit it. Keep layout, names, and
  everything the change list does not mention stable, so the user can see what moved.
- The project root when the visual should match real UI or code (a prototype of a page that
  exists, a diagram of modules that exist): look first, then draw what is there plus the
  design. The interview context or brief says whether the topic is a change to an existing app and
  where it lands (a route, page, or component).

## Source of truth

The questions are the source of truth; the visual is derived from them.

- **Answered** question: draw the decision, plain.
- **Open, reopened, or deferred** question: draw its recommended option and mark that region
  **assumed · Qn open** (dashed outline, or a small tag in the corner), so the visual reads
  as a map of what is settled and what is not.
- Never draw something the questions contradict, even if feedback asks for it. The
  interviewer handles that by reopening the question; you draw what the change list says.

## The file

`<session>/visual.html`, **one self-contained file**: inline CSS and JS, system fonts, no
network requests, no external assets. These are artifact
requirements; see [Server commands](README.md#server-commands) for the sandbox's security
guarantees. Before you finish, run `grep -n '://' <session>/visual.html`; the only
allowed hits are archify's credit link and, in the inline SVG fallback, nothing.

Start the file with an HTML comment: the topic, the questions it reflects (id and one
phrase each), which regions are assumed, and for a redraw what this version changed.

**Prototype** (kind = prototype): a working page, not a picture of one. Real layout, real
controls; the clicks, toggles, and states the design has; plausible fake data for the topic.

- **A change to an existing app** (an improvement or a new feature): the prototype shows
  what the user will actually see in the app, in place. Reproduce the real page it lands on,
  with the app's own chrome around it (navigation, header, sidebar, footer, neighbouring
  content), and the app's own look: read its stylesheets, design tokens, and the components
  the page uses; copy the colours, type scale, spacing, radii, borders, and control styles
  rather than approximating them. Existing parts are drawn as they are today; the new or
  changed parts are drawn as designed, so the two can be judged together. A screenshot-like
  fidelity is the goal: someone who uses the app should not be able to tell from the frame
  that it is a prototype. If the app loads a web font, use its nearest system fallback and
  say so in the header comment so the prototype stays usable offline.
- **An app that does not render as HTML** (Flutter, native iOS or Android): draw from the
  running app, never a hand-made HTML mock of it (owner, 6 Dec 2026). Build the screen for
  the web when the app can (`flutter build web`, the changed screen behind a flag or a route)
  and embed that build, or take screenshots of the real screen (the repo's verify skill,
  `fdb`, or `agent-device`) and draw the change on top of them. A mock is the fallback only
  when neither can run, and then the visual's `note` says so in one line.
- **A new UI** with nothing to match: a finished design, not a wireframe. Use the repo's
  DESIGN.md and tokens when it has them, else design it with the `impeccable` skill (and
  `design-os-designer` for its checks): real type scale, colour, spacing, every state the
  design has (empty, loading, error, long text), the visible micro-interactions (hover,
  focus, press, transitions under 300 ms). A static page is cheap; the polish should be
  decided here, where it costs least, not found during the build.
- **Expensive parts stay cheap** (owner, 4 Dec 2026): 3D, shaders, physics, heavy or
  scroll-driven animation, video, and data at real scale are drawn as still key frames with a
  one-line note of the motion or behaviour ("cards fan out in a 400 ms spring"). Never
  build them for the prototype.
- **Screen flow**: when the prototype has more than one screen, add a small screen-flow
  graph at the top (screens as nodes, the user action on each edge) whose nodes jump to
  each screen.

**Diagram** (kind = diagram): draw it with the `archify` skill (workflow, dataflow,
architecture, sequence, lifecycle/state, ERD, timeline; `explainer` for a system explainer
with panels), run its `finalize`, and copy the finalized HTML to `<session>/visual.html`;
it is self-contained. Keep the candidate as `<session>/visual.archify.json`; a redraw edits
that file and runs `finalize` again instead of starting over, and reads only the schema for its
type, not archify's references again. Never screenshot or view the result: the passing `finalize` receipt
is the check. Only when archify cannot express the topic, fall back to inline SVG with a
legend and labelled edges.

When the topic is a flow that moves between states (an onboarding, an order, a ticket, a
protocol) and the design names rules it must keep, model it with the `statechart` skill first:
TLC checks every path, and its `chart.lifecycle.json` is the archify lifecycle candidate for
`finalize` (a state that breaks a rule is drawn as a failure, the checked rules are on a card).
Show today's flow and the proposed one when both exist.

## Reply

Do not paste the file back. For a subagent draw, reply with ONE line: what the visual now
shows, or for a redraw what changed, naming question ids ("v3: discussion panel on the right
per Q3, sidebar collapsible per feedback"). The interviewer copies it into the version note.
For an inline draw, use that line as the version note and complete the send under
[Subagent or inline](SKILL.md#subagent-or-inline).
