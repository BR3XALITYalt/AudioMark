# AudioMark

AudioMark is a free, local-first audio and image watermarking workbench. It is a file encoder and detector, not a streaming filter.

## Current prototype

The browser app has separate **Encode** and **Decode** tabs with one shared media picker. It accepts audio and image files supported by the browser.

### Audio watermarking

The audio prototype uses **additive, keyed direct-sequence spread-spectrum (DSSS)** watermarking:

1. A printable ASCII message is packed into a length-matched packet with a 2-byte synchronization word, version, length, and CRC-16.
2. A deterministic pseudo-random chip sequence is generated from the user's passphrase.
3. The sequence is shaped into an audio band and added at a low level to short audio blocks.
4. The insertion level follows local energy in that band. Very quiet blocks are skipped so the watermark is concentrated in sections where the music is more likely to mask it.
5. The same packet is repeated throughout the track. The blind detector correlates against the keyed sequences, combines repeated observations across complete copies, and validates the packet. Each bit is spread across 512 pseudo-random chips. The shorter 2-byte synchronization word keeps packet overhead low while CRC-16 checks the recovered payload.

This is the audio analogue of hiding a tiny visual change in a busy scene: the mark is **added** where the host content can perceptually mask it. It does not replace audio samples with LSB data and does not rely on ultrasonic tones.

### Image watermarking

Images use a separate keyed pixel-domain method:

1. A printable ASCII message is stored in a compact packet with a format marker, version, message length, and CRC-16.
2. A deterministic pixel traversal is derived from the passphrase and image dimensions.
3. Each packet bit is written three times into the least-significant bits of RGB channels in fully opaque pixels. Alpha values and transparent pixels are left unchanged.
4. The output is exported as PNG so the pixel values are preserved exactly.

The image method makes changes of at most one RGB code value at selected pixels. It is intended for lossless PNG storage, not robust image distribution: JPEG recompression, resizing, cropping, color correction, screenshots, and other image processing can destroy the watermark. Small images or images without enough fully opaque pixels may not have sufficient capacity.

### Important audio algorithm qualification

The current audio implementation is an experimental **energy-gated masking proxy**, not a complete psychoacoustic model. Band energy is only a rough estimate of masking. A proper production version should calculate time-frequency masking thresholds and shape the added carrier around them.

Research has demonstrated additive pseudo-random audio watermarks shaped by temporal and frequency masking, including blind detection and resistance to MP3 compression. That research supports the direction, not any performance claim for this prototype:

- Swanson, Zhu, Tewfik and Boney, *Robust audio watermarking using perceptual masking* (1998): https://doi.org/10.1016/S0165-1684(98)00014-0
- Cvejic, Keskinarkaus and Seppanen, *Audio watermarking using m-sequences and temporal masking* (2001): https://doi.org/10.1109/ASPAA.2001.969584
- He and Scordilis, *Efficiently Synchronized Spread-Spectrum Audio Watermarking with Improved Psychoacoustic Model* (2008): https://doi.org/10.1155/2008/251868

## Browser and codec architecture

- No FFmpeg.wasm.
- No external JavaScript libraries or CDN dependencies.
- Audio input decoding uses the browser's native Web Audio `decodeAudioData()` implementation. Supported formats depend on the browser.
- Image input decoding uses the browser's native image decoder and canvas.
- Audio output is written directly as 24-bit PCM WAV by AudioMark's own WAV writer.
- Image output is written as PNG.
- Processing happens locally in the browser. Media files are not uploaded.

The prototype does not encode MP3 or OGG itself. To test audio codec resilience, export the watermarked WAV, convert a copy to OGG/MP3 using a separate encoder, then open that converted copy in AudioMark's detector. Image watermarks should be detected from the exported PNG, not a lossy JPEG re-encode.

## Watermark message and key

- Printable ASCII only.
- Maximum message: 32 printable ASCII characters. The packet is sized to the actual message length.
- A passphrase is required for both embedding and detection.
- The message is embedded in the media data, not only in file metadata.
- The passphrase seeds the watermark sequence. It is not a digital signature, encryption system, or proof of legal ownership.

The audio packet is repeated in fixed-duration blocks. Shorter messages produce shorter packets. The first prototype expects the recording to retain its beginning and original timing. Cropping, time stretching, or large encoder delays may prevent detection.

## Known limitations

- Experimental; not yet benchmarked against a broad OGG/MP3 transcoding matrix.
- Audio uses a masking proxy instead of a full psychoacoustic model.
- The audio detector searches supported packet lengths, but expects the file to start at the original beginning. Offset/crop synchronization is future work.
- Image watermarking is low-bit and lossless-only. JPEG compression, resizing, cropping, and visual edits are expected to break detection.
- Image watermarking uses fully opaque pixels only; transparent pixels and alpha values are not modified.
- Short audio may not contain a complete packet. Packet duration depends on message length: (6 + message characters) × 8 bits × 512 chips ÷ 11,025 chips/second. For example, a 10-character message needs about 5.9 seconds per packet. A 12-second clip can carry two complete copies.
- Acoustic speaker-to-microphone recovery is not implemented or claimed.
- The default audio embedding strength is 0.120, with a maximum addition RMS of 0.004. The watermark strength is a quality/robustness trade-off. Listen to the output and test the exact distribution pipeline before relying on it.

## Roadmap

- [x] Shared media picker and separate Encode / Decode tabs.
- [x] Audio additive keyed spread-spectrum prototype.
- [x] Keyed image pixel watermarking with PNG export.
- [x] Blind detection and packet integrity checks.
- [x] Native browser decoding and custom PCM WAV export; no FFmpeg.wasm.
- [ ] Broader signal-quality measurements and listening tests.
- [ ] True psychoacoustic time-frequency masking model.
- [ ] Search-based audio synchronization for encoder delay and cropped excerpts.
- [ ] Measured OGG Vorbis and MP3 robustness matrix.
- [ ] Optional OGG/MP3 output using a non-FFmpeg encoder.
- [ ] Robust transform-domain image watermarking that survives lossy recompression.

## License

GPL-3.0-or-later.

## Run the browser app

The project is a static site. To publish it with GitHub Pages:

1. Open the repository's **Settings**.
2. Open **Pages**.
3. Under **Build and deployment**, select **Deploy from a branch**.
4. Select branch `main` and folder `/(root)`, then save.

The site entry point is `index.html`. For local testing, serve the repository root through `localhost` rather than opening the page as a `file://` URL, because the app uses Web Crypto for key derivation.
