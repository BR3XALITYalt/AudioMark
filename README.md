# AutoMark

AutoMark is a free, local-first audio, image and video watermarking workbench. It is a file encoder and detector, not a streaming filter.

## Current prototype

The browser app has separate **Encode** and **Decode** tabs with one shared media picker. It accepts audio, image and video files supported by the browser.

### Audio watermarking

The audio prototype uses **additive, keyed direct-sequence spread-spectrum (DSSS)** watermarking:

1. A printable ASCII message is packed into a length-matched packet with a 2-byte synchronization word, version, length, and CRC-16.
2. A deterministic pseudo-random chip sequence is generated from the user's passphrase.
3. The sequence is shaped into an audio band and added at a low level to short audio blocks.
4. The insertion level follows local energy in that band. Very quiet blocks are skipped so the watermark is concentrated in sections where the music is more likely to mask it.
5. The same packet is repeated throughout the track. The blind detector correlates against the keyed sequences, combines repeated observations across complete copies, and validates the packet. Each bit is spread across 512 pseudo-random chips. The shorter 2-byte synchronization word keeps packet overhead low while CRC-16 checks the recovered payload.

This is the audio analogue of hiding a tiny visual change in a busy scene: the mark is **added** where the host content can perceptually mask it. It does not replace audio samples with LSB data and does not rely on ultrasonic tones.

### Video watermarking

Video files are processed frame by frame. Every frame is watermarked with `<message>|<HH:MM:SS.mmm>`, where the timestamp is that frame time in seconds for forensic review. The video audio track is also watermarked with the audio carrier. Browser export uses WebM via MediaRecorder (real-time, no FFmpeg). Video messages support up to 50 base characters because each frame adds the timestamp.

### Image watermarking

Images use an invisible, keyed **multi-scale pixel carrier with geometric synchronization**:

1. A printable ASCII message is packed with a format marker, version, length, and CRC-16.
2. The strongest payload layer makes tiny luminance adjustments at the 1×1 pixel scale. A weaker layer spreads the same packet across 2×2 blocks, and the weakest layer repeats it across 4×4 blocks.
3. Nine keyed, low-amplitude radial reference markers are distributed across a 3×3 normalized-position layout. They are encoded as subtle pixel-luminance changes, not visible QR squares, logos, borders, or overlays.
4. The decoder searches for marker identities, estimates the image-to-input transform, and reconstructs the original coordinate frame before reading the payload. This registration estimates scale, rotation, reflection, and translation. It can also recover an image shown inside a larger screenshot when enough markers remain visible.
5. The coarse 2×2 and 4×4 payload layers provide redundant observations when the primary pixel layer has been damaged. All marker adjustments are constrained so the combined channel change stays within four levels of the source image.
6. Image output supports PNG or JPEG. JPEG quality is adjustable; the default is 85 to match BitChat Android's outgoing-image encoder.

The current carrier capacity supports image messages up to **12 printable ASCII characters**. Audio messages retain the separate 32-character limit. The method is experimental: perceptual distortion and survival depend on image content and the exact resize/compression pipeline.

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
- Audio output is written directly as 24-bit PCM WAV by AutoMark's own WAV writer.
- Image output can be written as PNG or JPEG using the browser canvas encoder.
- Processing happens locally in the browser. Media files are not uploaded.

The prototype does not encode MP3 or OGG itself. To test audio codec resilience, export the watermarked WAV, convert a copy to OGG/MP3 using a separate encoder, then open that converted copy in AutoMark's detector. Image detection should be tested on the exact exported and redistributed file. Automated tests simulate BitChat Android scaling to 224 × 512, JPEG quality 85, display upscaling, and a 674 × 1,536 chat screenshot.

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
- Image watermarking uses three low-strength spatial scales: strongest at 1×1 pixels, weaker at 2×2 blocks, and weakest at 4×4 blocks. The two coarser layers provide redundant observations. Image messages are limited to 12 characters by carrier capacity.
- Version 5 uses invisible 3×3 reference markers for affine registration. Rotation, uniform scale, reflection, and translation are estimated from marker identities and positions. At least three non-collinear markers must remain detectable; severe cropping, perspective warping, or aggressive recompression can still prevent recovery.
- Automated Pillow tests exercise the Android-equivalent 224 × 512 JPEG quality-85 pipeline and a simulated 475 × 1,085 in-chat preview inside a 674 × 1,536 screenshot. This is a reproducible simulation, not a test executed inside the BitChat app itself.
- Short audio may not contain a complete packet. Packet duration depends on message length: (6 + message characters) × 8 bits × 512 chips ÷ 11,025 chips/second. For example, a 10-character message needs about 5.9 seconds per packet. A 12-second clip can carry two complete copies.
- Acoustic speaker-to-microphone recovery is not implemented or claimed.
- The default audio embedding strength is 0.120, with a maximum addition RMS of 0.004. The watermark strength is a quality/robustness trade-off. Listen to the output and test the exact distribution pipeline before relying on it.

## Roadmap

- [x] Shared media picker and separate Encode / Decode tabs.
- [x] Audio additive keyed spread-spectrum prototype.
- [x] Keyed, visually subtle multi-scale pixel watermark with PNG/JPEG export and invisible geometric registration.
- [x] Automated BitChat Android JPEG quality-85 and screenshot-survival tests.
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
