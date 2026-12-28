# node-beolink

BeoLink Multiroom for Node.js. It makes a room a product on the BeoLink network, so Bang & Olufsen products can play to it. You get PCM, with the moment each packet should sound.

No dependencies. Not affiliated with Bang & Olufsen.

## Use

```ts
import { Beolink } from '@sonn-audio/node-beolink';

const beolink = new Beolink({ address: '192.168.1.10' });
await beolink.start();

const room = beolink.addRoom({ name: 'Kitchen', serial: '90000001' });
await room.register();

room.on('session', ({ leader, source }) => {});
room.on('audio', ({ pcm, playAt, missing }) => {});
room.on('end', () => {});
```

- `address` is your IPv4 address on the network of the products.
- `serial` is eight digits, made up and stable. Never use the serial number of a real product.
- `pcm` is 44.1 kHz, 16 bit, stereo, little endian. It arrives about two seconds early.
- `playAt` is when the first frame should sound, on your own `process.hrtime.bigint()`. It is null while the clock of the products is not known, in the first seconds after `start`.
- `presentationTime` is the same moment on the clock of the products.
- `missing` is the number of packets lost right before this one.

It uses TCP 5222, TCP and UDP 1234, UDP 3319 and 3320, and mDNS (UDP 5353).

`beolink.clock.state` tells which product gives the time and how good the measurements are. The clock only follows. A cable gives better time than Wi-Fi.

## Registering

The products share one configuration, and one of them keeps it (`_beoconfig._tcp`). A leader only plays to a listener it finds there; to others it answers `Device not found in config`. `room.register()` adds the room, `room.unregister()` takes it out. Both only touch the entry of the room itself.

**This writes to the configuration of real products.** Unregister a room you no longer use.

Every value in the configuration has a revision number, which counts up for the whole house. `register` reads the configuration first and takes the next one. It writes nothing when the room is already there as it should be.

## How far it is

| Part | State |
|---|---|
| Finding products, being found | works with real products |
| Registering, session, audio | works with a BeoSound Core as leader and a BeoVision Eclipse as keeper |
| Following the PTP clock | works with a real product as master |
| Several rooms on one address | works; a leader sends one stream to an address. When one room leaves, a BeoSound Core stops the stream for the others too: to do |
| Mozart products (Beosound Level, Balance, ...) as leader | not tried; expected to use this same transport for older listeners |
| Networks without a product that keeps the configuration | not known |

Playing *to* B&O products, and controlling them, is not part of this package.

## Develop

```sh
npm install
npm test
```
