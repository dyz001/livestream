//! Pure-Rust software decoders used when WebCodecs is unavailable (insecure context, old Safari, ...)
//! or when the user forces "WASM 软解".
//!
//! * H.264 (Baseline/Main/High, CAVLC + CABAC) via the rust_h264 crate -> I420 planes
//! * AAC-LC via symphonia-codec-aac -> f32 planar PCM

use rust_h264::decoder::Decoder as H264Decoder;
use rust_h264::nal::{parse_avcc, parse_avcc_config};
use symphonia_codec_aac::AacDecoder;
use symphonia_core::codecs::audio::well_known::CODEC_ID_AAC;
use symphonia_core::codecs::audio::{AudioCodecParameters, AudioDecoder, AudioDecoderOptions};
use symphonia_core::packet::PacketRef;
use symphonia_core::units::{Duration, Timestamp};

/// One decoded picture, I420 (Y, then U, then V), tightly packed.
#[derive(Debug, Clone)]
pub struct YuvPicture {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl YuvPicture {
    pub fn y(&self) -> &[u8] {
        &self.data[..(self.width * self.height) as usize]
    }
}

pub struct SoftH264 {
    dec: H264Decoder,
    length_size: usize,
    pub frames: u64,
    pub errors: u64,
}

impl SoftH264 {
    /// avcc = AVCDecoderConfigurationRecord (the avcC box payload from the init segment).
    pub fn new(avcc: &[u8]) -> Result<SoftH264, String> {
        let cfg = parse_avcc_config(avcc).map_err(|e| e.to_string())?;
        let mut dec = H264Decoder::new();
        for nal in cfg.sps_nals.iter().chain(cfg.pps_nals.iter()) {
            dec.decode_nal(nal).map_err(|e| format!("parameter set: {:?}", e))?;
        }
        Ok(SoftH264 { dec, length_size: cfg.length_size, frames: 0, errors: 0 })
    }

    /// Decode one access unit (AVCC length-prefixed sample). Zero-delay: the picture is finalized
    /// right after its last NAL (our streams have exactly one picture per sample and no B-frames).
    pub fn decode(&mut self, sample: &[u8]) -> Result<Option<YuvPicture>, String> {
        let mut out = None;
        for nal in parse_avcc(sample, self.length_size) {
            match self.dec.decode_nal(&nal) {
                Ok(Some(f)) => out = Some(f),
                Ok(None) => {}
                Err(e) => {
                    self.errors += 1;
                    return Err(format!("{:?}", e));
                }
            }
        }
        if let Some(f) = self.dec.flush() {
            out = Some(f);
        }
        Ok(out.map(|f| {
            self.frames += 1;
            let mut data = Vec::with_capacity(f.y.len() + f.u.len() + f.v.len());
            data.extend_from_slice(&f.y);
            data.extend_from_slice(&f.u);
            data.extend_from_slice(&f.v);
            YuvPicture { width: f.width, height: f.height, data }
        }))
    }
}

pub struct SoftAac {
    dec: AacDecoder,
    pub sample_rate: u32,
    pub channels: usize,
    planes: Vec<Vec<f32>>,
}

impl SoftAac {
    /// asc = AudioSpecificConfig from the esds box.
    pub fn new(asc: &[u8]) -> Result<SoftAac, String> {
        let mut params = AudioCodecParameters::new();
        params.for_codec(CODEC_ID_AAC).with_extra_data(asc.to_vec().into_boxed_slice());
        let dec = AacDecoder::try_new(&params, &AudioDecoderOptions::default()).map_err(|e| format!("aac init: {}", e))?;
        let p = dec.codec_params();
        let sample_rate = p.sample_rate.unwrap_or(48000);
        let channels = p.channels.as_ref().map(|c| c.count()).unwrap_or(2);
        Ok(SoftAac { dec, sample_rate, channels, planes: Vec::new() })
    }

    /// Decode one raw AAC access unit; returns planar f32 (one Vec per channel).
    pub fn decode(&mut self, data: &[u8]) -> Result<&[Vec<f32>], String> {
        let pkt = PacketRef::new(0, Timestamp::new(0), Duration::new(1024), data);
        let buf = self.dec.decode_ref(&pkt).map_err(|e| format!("aac: {}", e))?;
        buf.copy_to_vecs_planar::<f32>(&mut self.planes);
        Ok(&self.planes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mp4::{parse_fragment, parse_init, split_stream, TrackKind};

    const FIXTURE: &[u8] = include_bytes!("../tests/fixture.mp4");
    // FFmpeg (libavcodec) reference decode of frames 0 and 119 of the fixture, yuv420p 160x90
    const REF_F000: &[u8] = include_bytes!("../tests/fixture_f000.yuv");
    const REF_F119: &[u8] = include_bytes!("../tests/fixture_f119.yuv");

    fn samples(kind: TrackKind) -> (crate::mp4::InitSegment, Vec<Vec<u8>>) {
        let (init_b, frags) = split_stream(FIXTURE).unwrap();
        let init = parse_init(&init_b).unwrap();
        let mut out = Vec::new();
        for f in &frags {
            for s in parse_fragment(f, &init).unwrap().samples.iter().filter(|s| s.kind == kind) {
                out.push(f[s.offset..s.offset + s.size].to_vec());
            }
        }
        (init, out)
    }

    fn compare(a: &[u8], b: &[u8]) -> (u32, f64) {
        assert_eq!(a.len(), b.len());
        let mut max = 0u32;
        let mut sum = 0f64;
        for (x, y) in a.iter().zip(b) {
            let d = (*x as i32 - *y as i32).unsigned_abs();
            max = max.max(d);
            sum += d as f64;
        }
        (max, sum / a.len() as f64)
    }

    #[test]
    fn h264_software_decode_matches_ffmpeg() {
        let (init, s) = samples(TrackKind::Video);
        let v = init.video.unwrap();
        let mut dec = SoftH264::new(&v.description).unwrap();
        let mut pics = Vec::new();
        for (i, smp) in s.iter().enumerate() {
            let p = dec.decode(smp).unwrap_or_else(|e| panic!("frame {}: {}", i, e));
            pics.push(p.expect("zero-delay: one picture per access unit"));
        }
        assert_eq!(pics.len(), 120);
        for p in &pics {
            assert_eq!((p.width, p.height), (160, 90));
            assert_eq!(p.data.len(), 160 * 90 * 3 / 2);
        }
        // real picture content: not black, not constant
        let y = pics[0].y();
        let mean = y.iter().map(|v| *v as f64).sum::<f64>() / y.len() as f64;
        let var = y.iter().map(|v| (*v as f64 - mean).powi(2)).sum::<f64>() / y.len() as f64;
        assert!(mean > 40.0 && var > 500.0, "mean {} var {}", mean, var);
        // pixel comparison against libavcodec
        let (max0, avg0) = compare(&pics[0].data, REF_F000);
        let (max1, avg1) = compare(&pics[119].data, REF_F119);
        assert!(max0 <= 2 && avg0 < 0.1, "frame 0 differs from ffmpeg: max {} avg {}", max0, avg0);
        assert!(max1 <= 2 && avg1 < 0.1, "frame 119 differs from ffmpeg: max {} avg {}", max1, avg1);
        // animated content: consecutive frames differ
        assert_ne!(pics[0].data, pics[1].data);
    }

    #[test]
    fn aac_software_decode_produces_the_beep() {
        let (init, s) = samples(TrackKind::Audio);
        let a = init.audio.unwrap();
        let mut dec = SoftAac::new(&a.description).unwrap();
        assert_eq!(dec.sample_rate, 48000);
        assert_eq!(dec.channels, 2);
        let mut left = Vec::new();
        let mut right_len = 0;
        for smp in &s {
            let planes = dec.decode(smp).unwrap();
            assert_eq!(planes.len(), 2);
            assert_eq!(planes[0].len(), 1024);
            left.extend_from_slice(&planes[0]);
            right_len += planes[1].len();
        }
        assert_eq!(left.len(), right_len);
        // fixture audio = 880 Hz beep during the first 100 ms of every second, silence otherwise.
        // AAC has 1024 samples of priming delay (ffmpeg writes an edit list we ignore), so check
        // windows well inside each region of second #1 (t=1.0..2.0 s).
        let rms = |a: f64, b: f64| {
            let (i, j) = (((a * 48000.0) as usize).min(left.len()), ((b * 48000.0) as usize).min(left.len()));
            (left[i..j].iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / (j - i).max(1) as f64).sqrt()
        };
        let beep = rms(1.03, 1.09);
        let quiet = rms(1.4, 1.9);
        assert!(beep > 0.3, "beep rms {}", beep);
        assert!(quiet < 0.01, "silence rms {}", quiet);
    }
}
