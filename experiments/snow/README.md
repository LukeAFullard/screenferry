# Snow: treating the camera like a radio

An experimental way to send files from a screen to a camera. The screen shows
what looks like TV static. It is **not** part of the `screenferry` package.

> **Status: simulation only.** Every speed below comes from a simulated camera.
> Nothing here has been tried on two real devices yet. PROJECT_PLAN.md asks for
> real-device evidence before any high-density symbology goes in, and this does
> not have it.

> ⚠️ **Flicker.** The sender fills the screen with fast-changing black-and-white
> static. Do not run it near anyone sensitive to flashing light.

## The idea

A QR reader finds dark and light squares and asks of each: black or white? That
needs large, crisp squares, one picture at a time. When the shutter catches two
pictures at once, the read fails.

Radios gave up on that approach long ago. They expect the signal to arrive
smeared, mixed with its neighbour and noisy, measure how it was damaged with a
few known symbols, undo that, and let strong error correction do the rest. Snow
does the same with light:

| Radio trick       | In Snow                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pilot symbols     | 1 module in 64 is known in advance. Its value also changes with the frame number, so each patch of the picture shows which frame it is and how much of the next one has bled in |
| Equalizer         | A 37-tap filter, learned from the pilots of every capture, undoes blur and sharpening. Modules can be about 2 camera pixels wide (a full-screen QR v40 has about 5)        |
| Interference      | Where two frames overlap, both are decoded: the stronger one first, then it is subtracted to read the other                                                             |
| Soft decisions    | LDPC codes use how sure each module is, not just its value                                                                                                              |
| Higher modulation | Optional: four grey levels, for two bits per module. The receiver learns where the greys land after the camera's own tone curve                                          |
| Erasure code      | Reed-Solomon over 416-byte blocks. Any big enough set of blocks rebuilds the file, so nothing has to be seen twice, or in order                                         |

Every block carries a CRC-32, and the demo checks the SHA-256 of the whole file.

## Simulated results

Whole files of random bytes, sent through `sim/channel.ts` and compared byte for
byte. All arrived identical. 1080p camera, screen at 30 frames a second.
The picture spans 92 % of the view (84 % in the "hard" row: any larger, and the
tilt pushes a corner ring out of sight).

| Conditions                              | Mode  | Camera | File   | Time   | Speed         |
| --------------------------------------- | ----- | ------ | ------ | ------ | ------------- |
| Good: steady, sharp                     | grey  | 60 fps | 1 MB   | 0.51 s | **1967 KB/s** |
| Typical phone, hand-held                | grey  | 60 fps | 1 MB   | 0.63 s | **1595 KB/s** |
| Typical phone, hand-held                | grey  | 30 fps | 900 KB | 0.83 s | 1088 KB/s     |
| Typical phone, hand-held                | black | 30 fps | 700 KB | 0.90 s | 781 KB/s      |
| USB webcam: soft, noisy, MJPEG          | black | 30 fps | 300 KB | 0.72 s | 414 KB/s      |
| Hard: dim, shaky, soft focus, tilted    | black | 30 fps | 250 KB | 0.83 s | 302 KB/s      |
| _QR v40 in the same "typical" camera_   |       | 30 fps |        |        | _70 KB/s_     |

"60 fps" and "30 fps" are simulated as 59 and 29, so that the camera drifts
through every possible timing against the screen instead of one lucky one.

For scale, figures other projects publish for themselves, on real devices. They
are **not** comparable with a simulation:

- [libcimbar](https://github.com/sz3/libcimbar/blob/master/PERFORMANCE.md):
  about 106 KB/s in its default mode, and over 1 Mbit/s in a beta mode.
- [Decimen Optical Transfer](https://github.com/bashalarmistalt/decimen-optical-transfer):
  418.5 KB/s sustained, desktop monitor to iPhone, with four QR codes at once.

### What the simulator covers, and what it does not

It models refresh timing, pixel response, rolling shutter, perspective, lens
distortion, focus and motion blur, vignetting, glare, noise, sharpening, noise
reduction, an S-shaped tone curve and JPEG. It does **not** model autofocus
hunting, video stabilisation, HDR tone mapping that varies across the picture,
reflections, moiré between screen and sensor, or a phone slowing down when hot.
Any of these could cut the speeds above, and grey mode is the more exposed one.

The speeds also assume a receiver that keeps up. One capture costs about 45 ms
(small, black and white) to 130 ms (large, grey) of processor time on the
machine used here, shared between up to 4 workers. A slower device skips
captures and takes longer. In desktop Chromium with a simulated webcam feed, on
a 4-core cloud machine that kept up with 8 to 13 captures a second, the demo
received at 230 to 430 KB/s.

### On the graphics chip

`src/gpu/` has a second receiver that does the heavy steps in WebGPU compute
shaders: straightening the picture, the equalizer, unmixing overlapping frames,
soft decisions and the LDPC decoder, one codeword per workgroup. The processor
still finds the picture, trains the equalizer and reads the headers, from a
small set of samples the chip hands back.

| Processor time per capture, one core    | Processor only | With the graphics chip |
| --------------------------------------- | -------------- | ---------------------- |
| 1080p, 44 x 24 cells, black and white   | 53 ms          | 6 ms                   |
| 1080p, 44 x 24 cells, grey              | 49 ms          | 7 ms                   |
| 4K, 80 x 44 cells, grey                 | 180 ms         | 17 ms                  |

**How long the chip itself takes is not known yet.** It was developed against
Chromium's software WebGPU, which shows that the results are right, not how fast
they come. On the simulated captures it reads the same blocks as the processor's
receiver, give or take a few hopeless ones. The demo times both on the device at
hand and uses the faster, and goes back to the processor if the chip fails.

## A file in one photo

Under **Send**, **Still** shows a picture that stands still. Photograph it with
any camera app and open the photo under **Receive**, or point the live camera
there at it. Nothing flickers. The page makes the dots as large as the file
allows. What one photo holds, on a screen that shows a dot as 2 x 2 pixels:

| Screen                       | Black and white | Four greys |
| ---------------------------- | --------------- | ---------- |
| 1920 x 1080                  | 29 KB           | 60 KB      |
| 3024 x 1964, or 3840 x 2160  | 74 KB           | 148 KB     |

A larger file becomes several pictures, to photograph in any order. Every
picture has its own blocks, so a spare one stands in for any that went wrong.
**Save picture** gives a PNG, and the page reads that too.

Simulated photos, hand-held and saved as JPEG, 12 megapixels unless it says
otherwise. All read whole:

- 150 KB in four greys, three different shots out of three; 75 KB in black and
  white with the screen filling only 60 % of the photo.
- 60 KB with the "hard" camera: dim, shaky, soft and tilted.
- 30 KB in photos of only 3 megapixels: with the reflection of a lamp, from 25
  degrees to the side, turned by 25 degrees, over- and underexposed, or with dots
  only 1.2 pixels wide.
- Photos of 24 and 48 megapixels, and one shrunk to 1600 pixels.

From 40 degrees to the side it finds nothing. Four greys do not survive a harsh
contrast curve, which some phones may apply. The simulator knows nothing of
colour filters on the sensor or of phones that merge several shots into one.

A photo has no next picture to make up for it, so the receiver's `patient` option
spends up to a few seconds on finding the corners where the quick search fails.

## A file inside a video

The **Video** tab puts a file inside a video clip: whoever films the screen while
it plays, with the page open on Receive, gets the file. It works on the device,
with the browser's own encoder, and reads the file back out of the finished
video before offering it. Three looks:

- **Panel**: a box of static in the picture.
- **Film grain**: the static is mixed into the whole picture at a quarter of full
  strength. It is plainly visible, like heavy grain. Only the corner rings are solid.
- **Static at the end**: the clip is untouched, and full-screen static follows
  for as long as the file needs.

Sites compress uploads again, and that hurts static more than anything else in a
video. So it changes only 7 to 15 times a second, with dots of 4 to 6 video
pixels. These are the page's own videos, compressed a second time and then filmed
by the simulated "typical" phone, hand-held at 30 fps. All files arrived identical.

| Look, clip | Second compression | File  | Time   |
| ----------------------------------- | ------------------ | ----- | ------ |
| Panel, wide street scene            | 5 Mbps             | 60 KB | 1.86 s |
| Panel, wide street scene            | 3 Mbps, 720p       | 60 KB | 1.93 s |
| Panel, upright animation            | 5 Mbps             | 30 KB | 0.66 s |
| Panel, upright animation            | 3 Mbps, 720p       | 30 KB | 0.66 s |
| Film grain, animation with much detail | 6 Mbps          | 60 KB | 2.21 s |
| Film grain, animation with much detail | 3 Mbps, 720p    | 60 KB | 2.21 s |
| Static at the end                   | 5 Mbps             | 60 KB | 0.59 s |
| Static at the end                   | 3 Mbps, 720p       | 60 KB | 0.59 s |

What is not known: how the compression of any real site treats it (this was
ffmpeg's x264), and how it looks to a real camera. Fainter grain, at 15 %, lost
a quarter to two thirds of its blocks, so the page does not offer it.

Before using this in public: a video with static needs a flicker warning, some
broadcasters and sites have rules on flashing images, and codes inside video
advertisements have US patents of their own.

## Try it

`examples/snow.html` is a single self-contained page: send, receive, and a
self-check that needs no camera. Open it on both devices. Cameras and checksums
need HTTPS, `localhost`, or a page opened from disk.

1. Receiving device: open **Check** and run it, to see whether it keeps up, and
   how the graphics chip compares with the processor.
2. Sending device: keep the defaults, then **Show the static**.
3. Receiving device: **Receive**, **Start camera**, and fill the view with the
   static, all four corner rings visible.
4. If "Blocks read" stays high, step up: smaller dots, then four greys.

**Copy these numbers** collects what a bug report or a results table needs.

## Known limits

- All four corner rings must be visible to start. After that, some may be hidden.
- Lens distortion up to about 3 % is handled. Beyond that, wide pictures lose
  blocks or do not lock.
- Files up to 109 MB at the default code rate. Nothing is encrypted: anyone who
  can film the screen can read the file.
- **Patents have had a first look only,** by reading claims, not by a lawyer.
  Both LDPC decoders find each message with running minimums from both ends of a
  check, rather than searching for the two smallest values and choosing between
  them. Keep it that way: the results are identical, and the other method is
  the subject of US patents still in force. Separately, there are active US
  patents on sending data as a sequence of on-screen codes in general, so get
  proper advice before building a commercial product on this.

## Working on it

```bash
npx vitest run experiments/snow
```

```bash
npx tsc -p experiments/snow
```

```bash
node experiments/snow/tools/check-gpu.mjs
```

sends whole files through the simulated camera to the WebGPU receiver. It needs
Playwright, or a browser of your own to open the page it serves. CI does not
run it.

```bash
node experiments/snow/tools/check-photo.mjs photos
```

photographs the page's still pictures with the simulated phone, saves the photos
in `photos`, and gives them back to the page. The same goes for this one:

```bash
node experiments/snow/tools/check-video.mjs clip.mp4 videos
```

makes a video in every look with the built page, and saves them in `videos`
(both need Playwright; CI does not run them). To compress one again and film it:

```bash
node experiments/snow/sim/watch.ts videos/panel.mp4 videos/inside.bin mbps=5 height=720
```

```bash
node experiments/snow/sim/bench.ts file:typical:44x24:3:30:bytes=700000 qr:typical:40:30
```

The bench takes `file` or `snow`, a camera preset (`good`, `typical`, `hard`,
`webcam`), the grid in 16-module cells, the code rate (0 to 3), the frame rate
and any camera setting to override: `depth=2` is grey, `cameraFps=59,readoutMs=10,exposureMs=6`
a 60 fps camera. It needs Node 22.18 or newer, which runs TypeScript directly.

```bash
node experiments/snow/tools/build-demo.mjs
```

rebuilds `examples/snow.html`, and `tools/build-wasm.sh` rebuilds the WebAssembly
from `kernel.c` (needs clang).
