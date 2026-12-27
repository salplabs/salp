# FADPCM reference fixture

`fadpcm-stereo.fsb` is a generated FSB5 bank, not a Minecraft game asset. It
contains 509 frames of stereo audio at 44100 Hz: two 140-byte FADPCM blocks per
channel with the final block trimmed to the declared sample count. Packed
nibbles are nonzero and deterministic; predictor indexes cover 0–15 (including
modulo-7 aliases), shifts cover 0, 2, 4, 6, 8, 10, 12 and 15, histories have both signs, and output
includes saturation at both signed PCM16 limits.

`fadpcm-stereo.pcm` is 2036 bytes of interleaved little-endian PCM16, generated
by the unmodified `src/coding/fadpcm_decoder.c` from vgmstream commit
`f7f764155b227f683adbab25402fe8f2be0b2ec2`, compiled with Clang `-O2 -fwrapv`.
The harness supplies memory reads, little-endian accessors, and `clamp16`;
it calls `decode_fadpcm` for each channel/block with channel spacing 2 and
trims the last block to 253 frames. It does not use this TypeScript decoder.
The regression test compares every decoded byte, not only headers or silence.

SHA-256:

- FSB: `ee3c0c923087b6c2cb6680f7cc42b59bb3aa8ea9a9d69aff2dff04d49c9c2814`
- PCM: `b240e1a227ac3325d6f7c5c33731b6393e1847f07b1aa7b6410ec398a19c52cb`

Reference decoder license: `apps/ide/public/licenses/vgmstream.txt`.
