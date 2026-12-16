export function encodePcm24Wav(channels, sampleRate) {
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 32) {
    throw new Error("Unsupported channel count.");
  }

  const frameCount = channels[0].length;
  if (!frameCount || channels.some(channel => channel.length !== frameCount)) {
    throw new Error("Audio channels have inconsistent lengths.");
  }

  const channelCount = channels.length;
  const bytesPerSample = 3;
  const blockAlign = channelCount * bytesPerSample;
  const dataSize = frameCount * blockAlign;

  if (dataSize > 0xffffffff - 36) {
    throw new Error("The resulting WAV would exceed the standard RIFF size limit.");
  }

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  function writeAscii(offset, value) {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  }

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 24, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;

  for (let frame = 0; frame < frameCount; frame++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const sample = Math.max(-1, Math.min(1, channels[channel][frame]));
      const integer = sample < 0
        ? Math.round(sample * 8388608)
        : Math.round(sample * 8388607);
      const unsigned = integer < 0 ? integer + 0x1000000 : integer;

      view.setUint8(offset++, unsigned & 0xff);
      view.setUint8(offset++, (unsigned >>> 8) & 0xff);
      view.setUint8(offset++, (unsigned >>> 16) & 0xff);
    }
  }

  return new Blob([buffer], { type: "audio/wav" });
}
