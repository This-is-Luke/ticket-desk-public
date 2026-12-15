# Notes: from a typed note to task cards

A how-to. You type a note in a project's channel — the kind you scribble after a call, with the
real work buried among the chatter — and a language model **running on your own computer** picks
out the tasks in it. Each task appears as a card with a **Start work** button, exactly like a
ticket card. Nothing starts until you press it.

> Typed notes only. Speaking a note from your phone, recording a long call and pulling tasks out
> of it, handing work to other people, and a record of who approved what are SRP Clave:
> https://thisisluke.dev/#srp-clave

Notes are off until you turn them on. With them off, a message that begins `note:` is an
ordinary message, the same as any other.

## What you need

- [Ollama](https://ollama.com), or another server that answers Ollama's `/api/chat`, running on
  the same computer as the desk.
- A model in it. A small one is fine: picking tasks out of a short note is light work. For
  example:

  ```
  ollama pull llama3.2:3b
  ```

## Turning it on

Add one line to the desk's env file (`~/.config/ticket-desk/env`), naming the model:

```
TICKET_NOTES_MODEL=llama3.2:3b
```

Restart the desk, then run `node bin/ticket-desk.mjs doctor`. Its `notes` line says whether the
model server answered and has that model, and if not, the command that fixes it.

The other settings are optional:

| Setting | Meaning |
|---|---|
| `TICKET_NOTES_MODEL` | The model to use. Setting this is what turns notes on. |
| `TICKET_NOTES_URL` | Where the model server is. Default `http://127.0.0.1:11434`. It must be this computer: `127.0.0.1`, `::1` or `localhost`. Any other address stops the desk from starting, with a message saying why. |
| `TICKET_NOTES_MAX_CHARS` | The longest note it will read. Default 4000, never more than 20000. A longer note is refused, not cut short. |
| `TICKET_NOTES_MAX_ITEMS` | The most cards one note can make. Default 5, never more than 20. |
| `TICKET_NOTES_TIMEOUT_SECONDS` | How long to wait for the model. Default 120. |
| `TICKET_NOTES_DIR` | A folder to drop note files into. See *Notes from a folder* below. |

Setting any of the others without `TICKET_NOTES_MODEL` stops the desk from starting: half a
setting is a mistake, and the desk says so rather than guessing.

## Writing a note

At the top level of a project's channel, start the message with `note:`:

```
note: Call with Priya. She was off last week, Lisbon sounded great.
The signup form lets people submit an empty email address, we need to block that.
Also the invoice PDF shows American dates, switch it to day/month/year for UK customers.
```

The desk answers in the note's thread while the model reads it, then posts one card per task in
the channel and says in the thread how many it made. Each card shows:

- a short title and a sentence or two of what is wanted;
- **From your note:** the words in your note the task came from, quoted.

Then it is a card like any other. **Start work** begins a session with the card as the request,
**Dismiss** says no, and replying in the card's thread begins it with your reply as the
instructions. The model and effort menus are there too.

Only an approver of that project, in that project's channel, can write a note or press a button
on its cards — the same two checks as everything else on the desk.

## What the desk checks, and what it tells you

- **The quote has to be in your note.** The model is asked to copy the words its task came from.
  The desk then looks for those words in what you actually typed. If they are not there, the
  card is marked **Unverified** and the words are not shown as a quote from you.
- **When it cannot make cards, it says so.** If the model server is not running, takes too long,
  or answers with something that is not the list it was asked for, you get a reply in the
  thread saying the note was not turned into cards and why. No card is ever made from half an
  answer.
- **If the model finds more tasks than the limit,** the first ones become cards and the reply
  says how many were left off.
- **Files attached to a note are not read.** Only the typed text is. The reply says so.

## What a note can and cannot do

A note, and everything the model says about it, is treated as information, never as an
instruction. Making cards from a note starts nothing, makes no branch and changes nothing in
any project. The card's words are escaped, so nothing in a note can mention a channel or
someone, or turn into a link that was not written as text. When you press Start, the session is
told the card was written by a model reading a note, and is given it marked as untrusted, the
same way a ticket is.

A note card names no ticket in Linear or Jira, so nothing is moved or written on a tracker when
it starts or closes, and `failed` does not apply to it.

The note goes to the model on your computer and nowhere else. The desk refuses a model address
that is not this computer, and will not follow a redirect from it.

## Notes from a folder

If you set `TICKET_NOTES_DIR` to a folder, for example:

```
TICKET_NOTES_DIR=/home/you/Notes/desk
```

the desk makes a folder inside it for each project that has a channel, named after the
project's short name (`/home/you/Notes/desk/dawn-maps`). Drop a `.txt` or `.md` file into one
and, within the poll interval (`TICKET_POLL_SECONDS`, 30 seconds by default), it is read as a
note for that project. The cards and the reply appear in the project's channel.

Each file is moved into a `carded` folder beside it before it is read, so it is only ever read
once. Links to files elsewhere are ignored. A project with no channel yet keeps its files
waiting until it has one.

## What this is not

Notes are deliberately small: you type, a model on your computer suggests cards, and you
decide. They do not listen to speech, read long recordings, give work to other people or keep a
record of who approved what. Those are what SRP Clave is for: https://thisisluke.dev/#srp-clave
