# AudioMark

AudioMark is a free, local-first audio watermarking workbench.

The intended workflow is simple: select an existing audio file, enter a watermark message, encode it, download the watermarked file, and later detect the watermark from a copy. It is not a streaming filter or a recording application.

## Project goals

- File-in / watermarked-file-out encoding.
- Blind detection: detection must not require the original audio.
- Short ASCII and UTF-8 watermark messages.
- Inaudible watermarking with a configurable robustness/quality trade-off.
- Local processing in the browser; audio should never need to be uploaded.
- Repeatable tests for MP3/OGG transcoding, resampling, trimming, and acoustic recording.
- A usable GUI. No command-line steps for normal users.

## Algorithm strategy

The primary candidate is [audiowmark](https://github.com/swesterfeld/audiowmark), an open-source keyed patchwork watermarking implementation. It uses a 128-bit payload, synchronization patterns, interleaving, and forward-error correction. Its documentation reports that watermarks usually survive MP3 or OGG encoding at 128 kbit/s or higher. That is a project-reported result and must be independently tested in AudioMark.

AudioMark should not replace this robust method with LSB replacement or ultrasonic-only marking:

- LSB changes are fragile under lossy encoding and resampling.
- Ultrasonic marks can be removed by codec low-pass filtering, playback hardware, microphones, or sample-rate conversion.
- A/B switching is useful for perceptual comparison, not a robust watermark format.

Other methods may be added as clearly labeled experimental modes, never represented as equally robust without tests.

## Message format

The primary engine carries 128 bits (16 bytes). AudioMark should accept UTF-8 text and encode messages of up to 16 bytes directly into that payload.

Longer messages need an explicit strategy. The initial design is to derive a 128-bit keyed identifier from the full message and export a small sidecar manifest that maps the identifier to the original text. The detector can recover the identifier from audio alone; recovering the full long message requires the manifest. The interface must explain this instead of pretending the complete text is embedded.

## Planned architecture

1. Browser GUI: plain HTML, CSS, and JavaScript.
2. Audio input/output: local file handling and an initial lossless WAV path.
3. Watermark engine: investigate an Emscripten/WebAssembly build of audiowmark using its raw-audio input/output interface.
4. Codec exports: add only after deterministic local tests exist. OGG/MP3 encoding must not silently alter or erase the watermark.
5. Detector: blind verification using the corresponding secret key.
6. Test harness: generate watermarked fixtures, transcode them, and measure detection results as well as audio quality.

## Acceptance tests

A release is not "robust" merely because it can decode its own untouched output.

At minimum, test:

- Encode -> detect without modification.
- Encode -> OGG Vorbis at 128, 192, and 256 kbit/s -> detect.
- Encode -> MP3 at 128, 192, and 320 kbit/s -> detect.
- Multiple consecutive lossy transcodes.
- 44.1 kHz / 48 kHz resampling.
- Mono conversion, moderate gain changes, and short excerpts.
- Blind detection without the source file.
- Listening tests for clicks, stutter, tonal artifacts, and other audible damage.

Microphone/speaker loopback is a separate, difficult test category. It must be reported separately and never implied by successful digital transcoding tests.

## Current status

Specification stage. No encoder or detector is implemented yet.

## Licensing

The project is intended to be GPL-3.0-or-later. Any integration or port of audiowmark code must preserve its GPL licensing and attribution.
