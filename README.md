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

Images use a separate keyed, block-based spread-spectrum method:

1. A printable ASCII message is stored in a compact packet with a format marker, version, message length, and CRC-16.
2. A keyed pseudo-random ordering selects normalized locations across a two-dimensional grid. The layout is based on image proportions rather than fixed pixel coordinates.
3. Each packet bit is embedded in three separate local blocks by adjusting a low-frequency luminance pattern. The detector correlates the same keyed block locations, votes across repetitions, and validates the packet with CRC-16.
4. Image output can be exported as lossless PNG or lossy JPEG. JPEG quality is adjustable.

The block pattern is intended to be more tolerant of recompression and moderate resizing than pixel LSB embedding. This is an experimental approach, not a guarantee: severe downscaling, cropping, perspective changes, image filters, or strong JPEG compression can still destroy the mark.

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
- Image output can be written as PNG or JPEG using the browser canvas encoder.
- Processing happens locally in the browser. Media files are not uploaded.

The prototype does not encode MP3 or OGG itself. To test audio codec resilience, export the watermarked WAV, convert a copy to OGG/MP3 using a separate encoder, then open that converted copy in AudioMark's detector. Image detection should be tested on the exact exported and redistributed file. The image method is designed to tolerate some JPEG damage, but its actual limit must be measured in the target app.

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
- Image watermarking uses repeated keyed low-frequency block carriers. Moderate resizing and JPEG tolerance are targets that require real-world testing.
- The detector expects the image region itself. A full BitChat conversation screenshot includes unrelated UI pixels, so crop to the displayed image before decoding. Automatic image-region discovery is not implemented.
- Browser tests cover the BitChat-like 475 × 1,085 display footprint and resized versions. They do not replace tests against BitChat itself or a real JPEG encode/decode cycle.
- Short audio may not contain a complete packet. Packet duration depends on message length: (6 + message characters) × 8 bits × 512 chips ÷ 11,025 chips/second. For example, a 10-character message needs about 5.9 seconds per packet. A 12-second clip can carry two complete copies.
- Acoustic speaker-to-microphone recovery is not implemented or claimed.
- The default audio embedding strength is 0.120, with a maximum addition RMS of 0.004. The watermark strength is a quality/robustness trade-off. Listen to the output and test the exact distribution pipeline before relying on it.

## Roadmap

- [x] Shared media picker and separate Encode / Decode tabs.
- [x] Audio additive keyed spread-spectrum prototype.
- [x] Keyed block-based image watermarking with PNG/JPEG export.
- [ ] Verify BitChat recompression and in-chat display resizing.
- [ ] Verify watermark recovery from screenshots cropped to the displayed image.
- [x] Blind detection and packet integrity checks.
- [x] Native browser decoding and custom PCM WAV export; no FFmpeg.wasm.
- [ ] Broader signal-quality measurements and listening tests.
- [ ] True psychoacoustic time-frequency masking model.
- [ ] Search-based audio synchronization for encoder delay and cropped excerpts.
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
