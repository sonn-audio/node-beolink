# node-beolink

BeoLink Multiroom for Node.js. It makes a room a product on the BeoLink network, so Bang & Olufsen products can play to it, and it can play to them. Audio is PCM, with the moment it should sound.

Its only dependency is `ws`. Not affiliated with Bang & Olufsen.

## Install

```sh
npm install @sonn-audio/node-beolink
```

It needs Node.js 22 or later, and is an ES module.

## Use

```ts
import { Beolink } from '@sonn-audio/node-beolink';

const beolink = new Beolink({ address: '192.168.1.10' });
await beolink.start();

const room = beolink.addRoom({ name: 'Kitchen', serial: '90000001' });
await room.register();

room.on('session', ({ leader, source }) => {});
room.on('audio', ({ pcm, playAt, missing }) => {});
room.on('end', ({ dismissed }) => {}); // dismissed: someone took the room out, the product plays on
```

- `address` is your IPv4 address on the network of the products.
- `serial` is eight digits, made up and stable. Never use the serial number of a real product.
- `pcm` is 16 bit, stereo, little endian. It arrives about two seconds early.
- `sampleRate` is that of what the product plays: 44100 for most music, 48000 for the radio of a BeoVision Eclipse. It can change when the source does.
- `playAt` is when the first frame should sound, on your own `process.hrtime.bigint()`. It is null while the clock of the products is not known, in the first seconds after `start`.
- `presentationTime` is the same moment on the clock of the products.
- `missing` is the number of packets lost right before this one.

A turntable on a line input is there without a sound too. With a `signal` the audio comes only while something sounds:

```ts
room.signal = { thresholdDb: -45, holdMs: 2000 }; // before the session begins
room.on('signal', (present) => {});
```

A room can also listen along without being invited. The product plays on:

```ts
await room.listen('3051.1293042.12345678@products.bang-olufsen.com', 'beoradio');
await room.leave();
```

Take the product and the source from the `source` news of a `WebProduct` (below): `jid`, and `id` up to the colon. Only a source with `shareable` can be listened to: one with the label `NONE`, one with `DECIMATE`, such as the inputs of a television, or the line input of a product, which has the label `PROPRIETARY`. Other sources with that label, such as streaming services, are left alone.

To play from a room to other products:

```ts
const playback = await room.play({ source: 'Radio' });
await playback.invite('2797.1293039.12345678@products.bang-olufsen.com');

playback.write(pcm, playAt);
playback.nowPlaying({ title: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', image: 'https://…/cover.jpg', duration: 562 }, 12);

await playback.dismiss('2797.1293039.12345678@products.bang-olufsen.com');
await playback.stop();
```

- `pcm` is 44.1 kHz, 16 bit, stereo, little endian, in pieces of any size. `playAt` is on `process.hrtime.bigint()`; give the audio about two seconds early.
- A piece that does not follow the one before it (more than 20 ms off) starts anew.
- `dismiss` asks the product to step out over its web interface (TCP 8080), and only when it still plays from this room.
- `nowPlaying` tells the products the track and the position in seconds. Call it every second; leave `duration` out for radio.
- `join` and `leave` tell which products listen. A product can also leave by itself.
- The room has to be registered, and the clock known: `invite` fails otherwise.
- A room listens or plays, not both. An invitation from another product ends the playback.

`beolink.addRoom(product, { listens: false })` makes a room that only plays to others: it turns invitations away. `beolink.addressOf(jid)` is the address a product has now.

### Sources the products choose themselves

A room can offer sources: inputs, and one radio. A product that is linked to the room, on the settings page of the product itself (BeoLink, two places at most), shows them among its own, also in the B&O app:

```ts
const sonn = beolink.addRoom({ name: 'Sonn', serial: '90000002' }, {
  listens: false,
  sources: [
    { id: 'turntable', name: 'Turntable', kind: 'linein' },
    { id: 'stations', name: 'Our radio', kind: 'radio' },
  ],
});
await sonn.register();

sonn.on('choose', ({ jid, source, playing, play, refuse }) => {
  const playback = play(); // or play(playing[0]), to play along with who has this source already
  playback.nowPlaying({ station: 'Radio 4', live: 'Bach' }, 0);
  playback.on('command', (command) => {}); // play, pause, next or previous
  playback.on('leave', () => playback.stop());
});
```

- The product waits until `play` or `refuse` is called, for six seconds at most. Without a listener for `choose` it is refused at once.
- Every `play()` is a playback of its own, so two products can each play something else from the same room.
- A product that chooses another source leaves the playback it had: you get `leave` there first.
- `setPaused(true)` shows that it stands still. It does nothing to the audio.
- `room.setSources([...])` and then `room.register()` changes what is offered, without a break in what plays.

It uses TCP 5222, TCP and UDP 1234, UDP 1235, 3319 and 3320, and mDNS (UDP 5353).

Audio that gets lost on the way is sent again when a product asks for it, on UDP 1235, and a room asks a product in the same way.

`beolink.clock.state` tells which product gives the time and how good the measurements are. The clock only follows. A cable gives better time than Wi-Fi.

## Registering

The products share one configuration, and one of them keeps it (`_beoconfig._tcp`). A leader only plays to a listener it finds there; to others it answers `Device not found in config`. `room.register()` adds the room, `room.unregister()` takes it out. Both only touch the entry of the room itself.

**This writes to the configuration of real products.** Unregister a room you no longer use.

A BeoVision Eclipse only plays along with a room that offers a source there: `addRoom({ name, serial }, { source: 'Music' })`. Without it the television accepts the invitation and then does nothing. A BeoSound Shape does not mind.

Every value in the configuration has a revision number, which counts up for the whole house. `register` reads the configuration first and takes the next one. It writes nothing when the room is already there as it should be, and resolves with whether it wrote. The products can lose an entry, for instance when they rebuild the configuration while you are away, so call `register` again every few minutes.

## A product itself

What a product plays, its volume and its controls go over its own web interface (TCP 8080). That needs no room, and works for whatever the product plays:

```ts
import { WebProduct } from '@sonn-audio/node-beolink';

const shape = new WebProduct('192.168.1.120');
shape.on('news', (news) => {
  if (news.type === 'volume') console.log(news.level, 'of', news.maximum);
  if (news.type === 'track') console.log(news.title, news.artist);
});
shape.on('offline', ({ reason, retryMs }) => console.log(reason, retryMs));
shape.start(); // begins with how things are now, until stop()

await shape.command('next');
await shape.setLevel(30);
await shape.stepLevel(-2);
await shape.takeAlong('3051.1293042.12345678@products.bang-olufsen.com'); // that one plays along
```

A product goes on telling of the levels before one that was just set. `asked` is the level it was last given and when, so a fader can wait for that one instead of jumping back. The connection is opened again by itself, within two seconds; `offline` comes at every try that fails.

The app shows the queue of the product itself. `setQueue` puts tracks in it, in place of what is there, and tells the ids they got; give the id of what plays along with `nowPlaying`, so it is marked:

```ts
const [id] = await shape.setQueue([{ url: 'http://192.168.1.10:7090/queue/1.mp3', title: 'So What', artist: 'Miles Davis' }]);
playback.nowPlaying({ title: 'So What', artist: 'Miles Davis' }, 12, new Map([[jid, id]]));

await shape.clearQueue([id]); // only when it is still in there
```

A product where such a track is chosen leaves the playback and asks for the `url`. Leave that request open without an answer, play the track, and `invite` the product again. Answer every address: a product goes through a queue it cannot play without end.

`news` is one of `source`, `listeners` (who play along), `track`, `station`, `progress`, `ended` and `volume`. The address can also be a function, for a product that gets another one. BeoLink itself only tells the volume when it is asked, so to follow it you need this.

## A room in the B&O app

An `AppProduct` is a room the app finds, adds and controls, as a BeoSound Core. It stands on its own: it needs no `Beolink`, and writes nothing to the products.

```ts
import { AppProduct, MdnsDiscovery } from '@sonn-audio/node-beolink';

const address = '192.168.1.10';
const publisher = new MdnsDiscovery(address);
const kitchen = new AppProduct({ name: 'Kitchen', serial: '90000001', address, port: 8081, publisher, sources: [{ id: 'turntable', name: 'Turntable' }] });
kitchen.on('source', (id) => {}); // chosen in the app
kitchen.on('command', (command) => {}); // play, pause, stop, next, previous, shuffle or repeat
kitchen.on('level', (level) => kitchen.setVolume(level)); // 0 to 100
kitchen.on('muted', (muted) => {});
kitchen.on('off', () => {}); // turned off in the app
await kitchen.start();

kitchen.setPlaying({ source: 'turntable', state: 'play', kind: 'music', track: { title: 'So What', artist: 'Miles Davis', duration: 562 }, position: 7 });
```

`kind` is `music`, `radio` or `linein`. The app has a pause button for the first two, and mutes a line-in instead.

`setListeners({ available, playing })` tells the app which products can play along, and which do, by their jid. What the user changes there comes as `join` and `leave`, with the jid of the product.

With music the app also shows a queue. Give it one with the option `queue`, a function that returns a part of it: `(start, count) => ({ items, total, current })`, or null when what plays does not come from a queue. Call `queueChanged()` when something in it changed. What the app wants done to it comes as the event `queue`: `play`, `remove`, `move` or `clear`.

The app also browses the media servers (DLNA) on the network. With a `ConnectCore` it can put their tracks in the queue: tell which ones you can play with the option `plays`, `(url) => boolean`, and each comes as the change `add`, with its `url`, its `index` and whether to `play` it now. A `ConnectCore` also has the event `seek`, in seconds.

A room can also offer the sources of the products themselves, such as the line input of a Core. `await new WebProduct(address).sources()` tells what a product has; those that are `shareable` can be played with `listen`. The product goes over to that source itself when it plays another, and stays silent when it is off:

```ts
kitchen.setBorrowed([{ jid, name: 'Core', source: { id: 'linein', name: 'Line-In', type: 'LINE IN' } }]);
kitchen.on('borrow', ({ jid, source }) => room.listen(jid, source.id)); // `room` is a room of a `Beolink`
```

### With a CD changer

A `ConnectCore` is the same room as a Beoconnect Core. It has the methods and events of an `AppProduct`, and one of its sources can be a CD changer such as the BeoSound 9000: the app then has its menu with the six discs.

```ts
import { ConnectCore } from '@sonn-audio/node-beolink';

const living = new ConnectCore({ name: 'Living room', serial: '90000002', address, port: 8082, publisher, sources: [{ id: 'bs9000', name: 'BeoSound 9000', discs: true }] });
living.on('disc', (id, disc) => {}); // 1 to 6
await living.start();

living.setPlaying({ source: 'bs9000', state: 'play', kind: 'linein', track: { title: 'BeoSound 9000', disc: 5, number: 3 }, position: 0 });
```

The buttons one to four of the app are the first four in the list: the sources in the order you give them, then the borrowed ones.

With `speakers: { type: 'Beolab 50', serial: '…' }` the app knows of a pair of BeoLab 50/90 on USB (`type` is `Beolab 50` or `Beolab 90`, written like that), and offers to set them up, which puts the pair under this product. `speakers` tells when that was done; pass what it gives (`linked`) from then on. The serial number is that of the pair itself.

The app asks everything of such a product on port 80 and 9339, whatever is announced. So there can be one on an address, `start` fails when one of those ports is taken (`ConnectCore.fits(address)` tells beforehand), and the process has to be allowed to open port 80. On macOS it then listens on all addresses.

Give every room a serial number and a port of its own, and keep them: the app did not add a room that took over the number and the port of an earlier one. Stop the publisher after the last room.

## How far it is

| Part | State |
|---|---|
| Finding products, being found | works with real products |
| Registering, session, audio | works with a BeoSound Core as leader and a BeoVision Eclipse as keeper |
| Playing to other products | works with a BeoSound Shape and a BeoVision Eclipse; also both at once |
| Sources the products choose | tried with a BeoSound Shape and one source at a time: choosing, radio news, next, previous, pause and play; several products at once only in the tests |
| Playing a source of a product | works with the line input of a BeoSound Core and the radio of a BeoSound Shape; the HDMI input of a BeoVision Eclipse sends its audio too |
| Following the PTP clock | works with a real product as master |
| Several rooms on one address | works; a leader sends one stream to an address, and names only one of the rooms there as listener |
| Mozart products (Beosound Level, Balance, ...) as leader | not tried; expected to use this same transport for older listeners |
| A room in the B&O app | adding, several rooms on one address, choosing a source, play and stop work with version 7.10 of the app; skipping, volume and what plays are not seen there yet |
| A room with a CD changer | adding it, its menu and choosing the changer work in the app, with the other half of the product on a port of its own; choosing a disc was seen with a trial version |
| BeoLab 50/90 on USB | setting up a pair in the app works, and makes it one product; tried with the 50, which is technically the same as the 90 |
| The queue and media servers in the app | tried with the requests the app sends, not with the app itself |
| Networks without a product that keeps the configuration | not known |

The rooms of a `Beolink` do not show up in the B&O app; that is what an `AppProduct` is for.

## Develop

```sh
npm install
npm test
```
