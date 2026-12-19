# Chorus

Play the same song on many phones at exactly the same time.

Chorus is a website, not an app you install. One phone starts a party and
hosts it. Everyone else scans a QR code, and every phone plays the music in
sync, within a millisecond or two. Put a few phones around a room and they
sound like one big speaker. It works on iPhone and Android.

## How to use it

1. On your phone, open the Chorus link and tap **Start a party**. Your phone
   is now the host.
2. Friends scan the QR code with their camera, or open the link and type the
   room code. Tap the room code at the top to show the QR code again.
3. Each phone taps **Tap to join**. Browsers only allow sound after a tap.
4. Tap **Add songs**, pick music from your phone, and press play.

**Keep Chorus open on the host phone, with the screen on.** The host phone
runs the party. If it locks, phones already playing carry on with the current
song, but nothing new can start until it's back.

### Tips

- **Anyone can control the music:** play, pause, skip, seek, add, reorder and
  remove songs.
- **New songs start together.** When the song changes, playback waits until
  every phone has the song, up to 15 seconds. Someone who joins mid-song
  starts at the right spot.
- **File types:** MP3, M4A/AAC, WAV and FLAC work everywhere. Files can be up
  to 100 MB each.
- **Bluetooth speakers and headphones** add a delay phones can't measure.
  Open **Phones → Play sync test beeps**. On the phone that sounds late, go to
  **This phone** and raise **Latency compensation** until the beeps line up.
  +100 to +250 ms is typical for Bluetooth. Each phone remembers its setting.
- **Same Wi-Fi works best**, or everyone on one phone's hotspot. Phones on
  different networks, or on mobile data, also work, through a relay.
- **Songs stay between phones.** They go directly from phone to phone and are
  never uploaded to a server. They're gone when the party ends.

## How the sync works

Telling every phone to "play now" doesn't work: each message arrives at a
slightly different moment, and every phone's audio has a different delay.
Chorus instead gets every phone to agree on what time it is, then schedules the
song for the same instant on each one.

1. **Shared clock** (`clock.js`). The host phone's clock is the party clock.
   Every other phone pings it four times a second. A ping proves the host read
   its clock somewhere between when the ping left and when the reply came back.
   Intersecting those time windows across many pings pins down the offset
   between the two clocks. Phone clocks also tick at slightly different
   speeds, so that drift is measured too, and older pings are corrected for it.
2. **Speaker clock** (`player.js`). The browser's
   `AudioContext.getOutputTimestamp()` reports which audio sample is coming out
   of the speaker at a given moment. That covers each phone's own audio
   latency.
3. **Schedule, don't trigger** (`host.js`). The host only ever says "song
   position P is heard at party time T", a little in the future. Each phone
   converts T to its own audio clock and starts the song at exactly that
   sample.
4. **Stay in sync.** Several times a second, each phone compares where the song
   is with where it should be. It fixes small differences by changing the speed
   by up to 0.25%, which you can't hear. After a hiccup it fades back in at the
   right spot.

Phones connect to each other directly with WebRTC (`net.js`). The free
[PeerJS](https://peerjs.com) service only introduces them, and relays the data
when two networks block a direct connection. Clock pings get their own channel,
so a song download never delays them.

## Accuracy

`npm test` runs a check with a host and four guest phones in headless
Chromium. The guests' clocks are wrong by seconds to minutes and drift at
different speeds. The host answers clock pings with random delays of up to
20 ms each way. The phones connect over real WebRTC and play two songs. The
test seeks, adds a late joiner, auto-advances, plays the sync test, pauses and
ends the party. At each step it measures, in real time, when each phone's
speaker plays the same moment of the song.

The largest gap between any two phones was **under 2 ms**, and usually under
1 ms. Sound travels 34 cm in a millisecond, so that's like moving a speaker
less than a metre. You start to hear an echo at roughly 10–20 ms.

These are simulated phones. Real phones add one unknown: how accurately each
browser reports its own speaker latency. If one phone sounds off, use the sync
test beeps and the latency slider.

To run the test: `npm install && npx playwright install chromium && npm test`.

## Hosting your own copy

Chorus is plain static files, with no build step and no server. Serve the
folder from any HTTPS host, for example GitHub Pages: Settings → Pages →
Deploy from branch → `main`, `/ (root)`. HTTPS is needed for keeping screens
awake.

## Files

```
index.html  the page
app.js      UI and glue
host.js     the party "server", running in the host phone's browser
net.js      phone-to-phone connections (WebRTC via PeerJS)
clock.js    clock sync
player.js   audio scheduling and drift correction
style.css   styles
vendor/     PeerJS and a QR code generator (both MIT licensed)
test/       automated multi-phone sync test
```
