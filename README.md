# AudioMark

AudioMark is a free, local-first audio watermarking workbench. It is a file encoder and detector, not a streaming filter.

## Current prototype

The browser prototype uses **additive, keyed direct-sequence spread-spectrum (DSSS)** watermarking:

1. A printable ASCII message is packed into a length-matched packet with a 2-byte synchronization word, version, length, and CRC-16.
2. A deterministic pseudo-random chip sequence is generated from the user's passphrase.
3. The sequence is shaped into an audio band and added at a low level to short audio blocks.
4. The insertion level follows local energy in that band. Very quiet blocks are skipped so the watermark is concentrated in sections where the music is more likely to mask it.
5. The same packet is repeated throughout the track. The blind detector correlates against the keyed sequences, combines repeated observations across complete copies, and validates the packet. Each bit is spread across 512 pseudo-random chips. The shorter 2-byte synchronization word keeps packet overhead low while CRC-16 checks the recovered payload.

This is the audio analogue of hiding a tiny visual change in a busy scene: the mark is **added** where the host content can perceptually mask it. It does not replace audio samples with LSB data and does not rely on ultrasonic tones.

### Important algorithm qualification

The current implementation is an experimental **energy-gated masking proxy**, not a complete psychoacoustic model. Band energy is only a rough estimate of masking. A proper production version should calculate time-frequency masking thresholds and shape the added carrier around them.

Research has demonstrated additive pseudo-random audio watermarks shaped by temporal and frequency masking, including blind detection and resistance to MP3 compression. That research supports the direction, not any performance claim for this prototype:

- Swanson, Zhu, Tewfik and Boney, *Robust audio watermarking using perceptual masking* (1998): https://doi.org/10.1016/S0165-1684(98)00014-0
- Cvejic, Keskinarkaus and Seppanen, *Audio watermarking using m-sequences and temporal masking* (2001): https://doi.org/10.1109/ASPAA.2001.969584
- He and Scordilis, *Efficiently Synchronized Spread-Spectrum Audio Watermarking with Improved Psychoacoustic Model* (2008): https://doi.org/10.1155/2008/251868

## Browser and codec architecture

- No FFmpeg.wasm.
- No external JavaScript libraries or CDN dependencies.
- Input decoding uses the browser's native Web Audio `decodeAudioData()` implementation. Supported formats depend on the browser.
- Output is written directly as 24-bit PCM WAV by AudioMark's own WAV writer.
- Processing happens locally in the browser. Audio files are not uploaded.

The prototype does not encode MP3 or OGG itself. To test lossy-codec resilience, export the watermarked WAV, convert a copy to OGG/MP3 using a separate encoder, then open that converted copy in AudioMark's detector.

## Watermark message and key

- Printable ASCII only.
- Maximum message: 32 printable ASCII characters. The packet is sized to the actual message length.
- A passphrase is required for both embedding and detection.
- The message is embedded in the audio packet, not only in file metadata.
- The passphrase seeds the spread-spectrum sequence. It is not a digital signature, encryption system, or proof of legal ownership.

The packet is repeated in fixed-duration blocks. Shorter messages produce shorter packets. The first prototype expects the recording to retain its beginning and original timing. Cropping, time stretching, or large encoder delays may prevent detection.

## Known limitations

- Experimental; not yet benchmarked against OGG/MP3 transcoding.
- A masking proxy is used instead of a full psychoacoustic model.
- The detector searches supported packet lengths, but expects the file to start at the original beginning. Offset/crop synchronization is future work.
- Short audio may not contain a complete packet. Packet duration depends on message length: (6 + message characters) × 8 bits × 512 chips ÷ 11,025 chips/second. For example, a 10-character message needs about 5.9 seconds per packet. A 12-second clip can carry two complete copies.
- Acoustic speaker-to-microphone recovery is not implemented or claimed.
- The default embedding strength is 0.120, with a maximum addition RMS of 0.004. The watermark strength is a quality/robustness trade-off. Listen to the output and test the exact distribution pipeline before relying on it.

## Roadmap

- [x] File-in / file-out browser interface.
- [x] Additive keyed spread-spectrum prototype.
- [x] Blind detection and packet integrity check.
- [x] Native browser decoding and custom PCM WAV export; no FFmpeg.wasm.
- [x] Automated clean round-trip, wrong-key, and WAV-header test harness (CI result pending).
- [ ] Broader signal-quality measurements and listening tests.
- [ ] True psychoacoustic time-frequency masking model.
- [ ] Search-based synchronization for encoder delay and cropped excerpts.
- [ ] Measured OGG Vorbis and MP3 robustness matrix.
- [ ] Optional OGG/MP3 output using a non-FFmpeg encoder.

## License

GPL-3.0-or-later.


## Run the browser app

The project is a static site. To publish it with GitHub Pages:

1. Open the repository's **Settings**.
2. Open **Pages**.
3. Under **Build and deployment**, select **Deploy from a branch**.
4. Select branch `main` and folder `/(root)`, then save.

The site entry point is `index.html`. For local testing, serve the repository root through `localhost` rather than opening the page as a `file://` URL, because the app uses Web Crypto for key derivation.
