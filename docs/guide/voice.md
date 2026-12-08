# Spoken orders

Hold **V**, say the order, let go.

> *"Group two, move north two hundred metres."*
> → the voice bar reads back **Group 2, 2 aircraft: move north 200 metres**
> → say *"confirm"* (or press **Enter**) and it flies.

**Halt** and **land** go out the moment you let go — they only ever bring aircraft to rest,
and an emergency stop must not wait for a confirmation. Everything else is read back first
and waits for **"confirm"** / **Enter**, or **"cancel"** / **Esc** to drop it.

You can also click and hold the **HOLD V TO TALK** button, or type an order into the voice
bar and press Enter — the same words work.

## What you can say

An order is **who**, then **what**. Leave out *who* and it applies to the current selection.

### Who

| Say | Means |
|---|---|
| *all*, *all units*, *everyone* | every aircraft |
| *group two* | control group 2 (Ctrl+2 sets it) |
| *aircraft three*, *unit 3*, *drone three* | the aircraft with sysid 3 |
| *Falcon one*, *Falcon one two* | an aircraft by name — callsign digits may be read one by one |
| *aircraft one and three* | several |
| *selected* | the current selection (same as saying nothing) |

### What

| Say | Order | Notes |
|---|---|---|
| *halt*, *stop*, *hold*, *freeze* | halt | immediate |
| *land*, *come down* | land | immediate |
| *take off* [*to twenty metres*] | takeoff | 15 m if no altitude given |
| *move north two hundred* | move | any order: *go two hundred metres north* |
| *move northeast one fifty* | move | eight compass points; *one fifty* = 150 |
| *move bearing one twenty, one kilometre* | move | any bearing in degrees |
| *form wedge*, *form up in a column* | form_up | any formation name, including the UI's (*arrowhead*, *grid*, *diagonal left*) |
| *orbit aircraft three* [*radius sixty*] | orbit | around that aircraft's position; 40 m if no radius |
| *follow Falcon one* | follow | |
| *look at aircraft two* | look_at | |
| *confirm*, *execute*, *yes* | — | sends the order waiting for confirmation |
| *cancel*, *abort*, *never mind* | — | drops it |

Distances accept *metres*, *kilometres*, *feet*; numbers in digits or words. Speech
recognition's usual slips are understood where they cannot be anything else: *"group to"*
is group two, *"hold"* is halt, *"radio sixty"* is radius sixty.

Anything else is refused with what was heard and the list of orders — it never guesses.

## How it works

1. While you hold V, the microphone records.
2. **Whisper** (the tiny English model) turns it into text — inside the app, on your
   computer. No audio leaves the machine, and it works offline.
3. A fixed **grammar** turns the text into one of the nine orders. Not a language model: a
   grammar is instant, predictable, and cannot invent an order you did not give.
4. The order goes through exactly the same path as a mouse click — same safety checks,
   same audit log, issued as you.

Transcription takes about a second for a short phrase. The model loads a couple of seconds
after the map opens; until then the bar reads **LOADING SPEECH…**.

## Microphone

- **Desktop app**: allowed automatically, for scdrone's own page only.
- **Browser**: the browser asks the first time.
- The bar shows **LISTENING** while recording and **HEARING…** while transcribing. If it shows
  **no microphone**, check your system's input device; on Linux, run the app from a terminal
  to see the error.

## Coming later

Spoken readback, a ghost preview of a spoken order on the map, and handing orders the
grammar does not know (*"put a drone over that building every ten minutes"*) to your
connected agent.
