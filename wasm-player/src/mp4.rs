//! Minimal, allocation-light fragmented MP4 (ISO BMFF) demuxer.
//!
//! Init segment: ftyp + moov(trak(tkhd, mdia(mdhd, hdlr, minf(stbl(stsd(avc1/avcC | mp4a/esds))))), mvex(trex))
//! Media fragment: moof(mfhd, traf(tfhd, tfdt, trun...)) + mdat

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackKind {
    Video,
    Audio,
}

pub struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    pub fn at(b: &'a [u8], p: usize) -> Self {
        Rd { b, p }
    }
    fn need(&self, n: usize) -> Result<(), String> {
        if self.p.checked_add(n).map_or(true, |e| e > self.b.len()) {
            Err(format!("unexpected end of data at {} (need {})", self.p, n))
        } else {
            Ok(())
        }
    }
    pub fn u8(&mut self) -> Result<u8, String> {
        self.need(1)?;
        let v = self.b[self.p];
        self.p += 1;
        Ok(v)
    }
    pub fn u16(&mut self) -> Result<u16, String> {
        self.need(2)?;
        let v = u16::from_be_bytes([self.b[self.p], self.b[self.p + 1]]);
        self.p += 2;
        Ok(v)
    }
    pub fn u24(&mut self) -> Result<u32, String> {
        self.need(3)?;
        let v = ((self.b[self.p] as u32) << 16) | ((self.b[self.p + 1] as u32) << 8) | self.b[self.p + 2] as u32;
        self.p += 3;
        Ok(v)
    }
    pub fn u32(&mut self) -> Result<u32, String> {
        self.need(4)?;
        let v = u32::from_be_bytes([self.b[self.p], self.b[self.p + 1], self.b[self.p + 2], self.b[self.p + 3]]);
        self.p += 4;
        Ok(v)
    }
    pub fn u64(&mut self) -> Result<u64, String> {
        let hi = self.u32()? as u64;
        let lo = self.u32()? as u64;
        Ok((hi << 32) | lo)
    }
    pub fn skip(&mut self, n: usize) -> Result<(), String> {
        self.need(n)?;
        self.p += n;
        Ok(())
    }
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        self.need(n)?;
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        Ok(s)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct BoxRef {
    pub typ: [u8; 4],
    pub start: usize,
    pub body: usize,
    pub end: usize,
}

impl BoxRef {
    pub fn is(&self, t: &[u8; 4]) -> bool {
        &self.typ == t
    }
    pub fn name(&self) -> String {
        String::from_utf8_lossy(&self.typ).into_owned()
    }
}

/// Reads one box header at pos; Ok(None) if fewer than 8 bytes remain before limit.
pub fn read_box(b: &[u8], pos: usize, limit: usize) -> Result<Option<BoxRef>, String> {
    if pos + 8 > limit {
        return Ok(None);
    }
    let size32 = u32::from_be_bytes([b[pos], b[pos + 1], b[pos + 2], b[pos + 3]]) as u64;
    let typ = [b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]];
    let (size, hdr) = match size32 {
        1 => {
            if pos + 16 > limit {
                return Err("truncated largesize box".into());
            }
            let mut r = Rd::at(b, pos + 8);
            (r.u64()?, 16usize)
        }
        0 => ((limit - pos) as u64, 8usize),
        s => (s, 8usize),
    };
    if size < hdr as u64 {
        return Err(format!("bad box size {} for '{}'", size, String::from_utf8_lossy(&typ)));
    }
    let end = pos as u64 + size;
    if end > limit as u64 {
        return Err(format!("box '{}' overruns its parent ({} > {})", String::from_utf8_lossy(&typ), end, limit));
    }
    Ok(Some(BoxRef { typ, start: pos, body: pos + hdr, end: end as usize }))
}

pub fn children(b: &[u8], start: usize, end: usize) -> Result<Vec<BoxRef>, String> {
    let mut v = Vec::new();
    let mut p = start;
    while let Some(bx) = read_box(b, p, end)? {
        p = bx.end;
        v.push(bx);
    }
    Ok(v)
}

fn find(list: &[BoxRef], t: &[u8; 4]) -> Option<BoxRef> {
    list.iter().copied().find(|x| x.is(t))
}

fn need_box(list: &[BoxRef], t: &[u8; 4], ctx: &str) -> Result<BoxRef, String> {
    find(list, t).ok_or_else(|| format!("missing '{}' in {}", String::from_utf8_lossy(t), ctx))
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct VideoTrack {
    pub track_id: u32,
    pub timescale: u32,
    pub codec: String,
    pub width: u16,
    pub height: u16,
    /// Full avcC box payload (AVCDecoderConfigurationRecord) = WebCodecs description.
    pub description: Vec<u8>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AudioTrack {
    pub track_id: u32,
    pub timescale: u32,
    pub codec: String,
    pub sample_rate: u32,
    pub channels: u16,
    /// AudioSpecificConfig from esds = WebCodecs description.
    pub description: Vec<u8>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Trex {
    pub track_id: u32,
    pub default_duration: u32,
    pub default_size: u32,
    pub default_flags: u32,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct InitSegment {
    pub video: Option<VideoTrack>,
    pub audio: Option<AudioTrack>,
    pub trex: Vec<Trex>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    pub kind: TrackKind,
    pub track_id: u32,
    pub dts_ms: f64,
    pub pts_ms: f64,
    pub duration_ms: f64,
    pub is_keyframe: bool,
    /// Byte range of the sample inside the fragment buffer passed to parse_fragment.
    pub offset: usize,
    pub size: usize,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Fragment {
    pub sequence: u32,
    pub samples: Vec<Sample>,
}

impl Fragment {
    pub fn video_duration_ms(&self) -> f64 {
        self.samples.iter().filter(|s| s.kind == TrackKind::Video).map(|s| s.duration_ms).sum()
    }
    pub fn audio_duration_ms(&self) -> f64 {
        self.samples.iter().filter(|s| s.kind == TrackKind::Audio).map(|s| s.duration_ms).sum()
    }
    pub fn starts_with_keyframe(&self) -> bool {
        self.samples.iter().find(|s| s.kind == TrackKind::Video).map_or(true, |s| s.is_keyframe)
    }
}

pub fn parse_init(b: &[u8]) -> Result<InitSegment, String> {
    let top = children(b, 0, b.len())?;
    let moov = need_box(&top, b"moov", "init segment")?;
    let mut init = InitSegment::default();
    for bx in children(b, moov.body, moov.end)? {
        if bx.is(b"trak") {
            parse_trak(b, &bx, &mut init)?;
        } else if bx.is(b"mvex") {
            for t in children(b, bx.body, bx.end)? {
                if t.is(b"trex") {
                    let mut r = Rd::at(b, t.body);
                    r.skip(4)?;
                    let track_id = r.u32()?;
                    r.skip(4)?;
                    let default_duration = r.u32()?;
                    let default_size = r.u32()?;
                    let default_flags = r.u32()?;
                    init.trex.push(Trex { track_id, default_duration, default_size, default_flags });
                }
            }
        }
    }
    if init.video.is_none() && init.audio.is_none() {
        return Err("init segment has no supported audio/video track".into());
    }
    Ok(init)
}

fn parse_trak(b: &[u8], trak: &BoxRef, init: &mut InitSegment) -> Result<(), String> {
    let tc = children(b, trak.body, trak.end)?;
    let tkhd = need_box(&tc, b"tkhd", "trak")?;
    let mut r = Rd::at(b, tkhd.body);
    let ver = r.u8()?;
    r.skip(3)?;
    r.skip(if ver == 1 { 16 } else { 8 })?;
    let track_id = r.u32()?;

    let mdia = need_box(&tc, b"mdia", "trak")?;
    let mc = children(b, mdia.body, mdia.end)?;
    let mdhd = need_box(&mc, b"mdhd", "mdia")?;
    let mut r = Rd::at(b, mdhd.body);
    let ver = r.u8()?;
    r.skip(3)?;
    r.skip(if ver == 1 { 16 } else { 8 })?;
    let timescale = r.u32()?;
    if timescale == 0 {
        return Err("mdhd timescale is 0".into());
    }
    let hdlr = need_box(&mc, b"hdlr", "mdia")?;
    let mut r = Rd::at(b, hdlr.body);
    r.skip(8)?;
    let handler = r.bytes(4)?;

    let minf = need_box(&mc, b"minf", "mdia")?;
    let stbl = need_box(&children(b, minf.body, minf.end)?, b"stbl", "minf")?;
    let stsd = need_box(&children(b, stbl.body, stbl.end)?, b"stsd", "stbl")?;
    let entries = children(b, stsd.body + 8, stsd.end)?;
    let entry = match entries.first() {
        Some(e) => *e,
        None => return Err("empty stsd".into()),
    };

    match handler {
        b"vide" => {
            if !(entry.is(b"avc1") || entry.is(b"avc3")) {
                return Err(format!("unsupported video sample entry '{}'", entry.name()));
            }
            let mut r = Rd::at(b, entry.body + 24);
            let width = r.u16()?;
            let height = r.u16()?;
            let ec = children(b, entry.body + 78, entry.end)?;
            let avcc = need_box(&ec, b"avcC", "avc1")?;
            let description = b[avcc.body..avcc.end].to_vec();
            if description.len() < 4 {
                return Err("avcC too short".into());
            }
            let codec = format!("avc1.{:02x}{:02x}{:02x}", description[1], description[2], description[3]);
            init.video = Some(VideoTrack { track_id, timescale, codec, width, height, description });
        }
        b"soun" => {
            if !entry.is(b"mp4a") {
                return Err(format!("unsupported audio sample entry '{}'", entry.name()));
            }
            let mut r = Rd::at(b, entry.body + 8);
            let sound_ver = r.u16()?;
            r.skip(6)?;
            let channels = r.u16()?;
            r.skip(6)?;
            let rate_fixed = r.u32()?;
            let extra = match sound_ver {
                1 => 16,
                2 => 36,
                _ => 0,
            };
            let ec = children(b, entry.body + 28 + extra, entry.end)?;
            let esds = need_box(&ec, b"esds", "mp4a")?;
            let (oti, asc) = parse_esds(&b[esds.body..esds.end])?;
            if oti != 0x40 && oti != 0x67 {
                return Err(format!("unsupported audio object type indication 0x{:02x}", oti));
            }
            let aot = asc.first().map(|v| v >> 3).unwrap_or(2);
            let mut sample_rate = rate_fixed >> 16;
            if sample_rate == 0 {
                sample_rate = timescale;
            }
            init.audio = Some(AudioTrack { track_id, timescale, codec: format!("mp4a.40.{}", aot), sample_rate, channels, description: asc });
        }
        _ => {}
    }
    Ok(())
}

fn desc_header(r: &mut Rd) -> Result<(u8, usize), String> {
    let tag = r.u8()?;
    let mut len = 0usize;
    for _ in 0..4 {
        let c = r.u8()?;
        len = (len << 7) | (c & 0x7f) as usize;
        if c & 0x80 == 0 {
            break;
        }
    }
    Ok((tag, len))
}

/// Returns (objectTypeIndication, AudioSpecificConfig).
pub fn parse_esds(body: &[u8]) -> Result<(u8, Vec<u8>), String> {
    let mut r = Rd::at(body, 0);
    r.skip(4)?; // fullbox
    let (tag, _) = desc_header(&mut r)?;
    if tag != 0x03 {
        return Err(format!("esds: expected ES_Descriptor, got tag {}", tag));
    }
    r.skip(2)?;
    let f = r.u8()?;
    if f & 0x80 != 0 {
        r.skip(2)?;
    }
    if f & 0x40 != 0 {
        let l = r.u8()? as usize;
        r.skip(l)?;
    }
    if f & 0x20 != 0 {
        r.skip(2)?;
    }
    let (tag, _) = desc_header(&mut r)?;
    if tag != 0x04 {
        return Err(format!("esds: expected DecoderConfigDescriptor, got tag {}", tag));
    }
    let oti = r.u8()?;
    r.skip(12)?;
    let (tag, len) = desc_header(&mut r)?;
    if tag != 0x05 {
        return Err(format!("esds: expected DecoderSpecificInfo, got tag {}", tag));
    }
    Ok((oti, r.bytes(len)?.to_vec()))
}

/// Parses moof(+mdat) boxes. Sample offsets are relative to buf.
pub fn parse_fragment(b: &[u8], init: &InitSegment) -> Result<Fragment, String> {
    let top = children(b, 0, b.len())?;
    let mut frag = Fragment::default();
    let mut seen_moof = false;
    for (i, bx) in top.iter().enumerate() {
        if !bx.is(b"moof") {
            continue;
        }
        seen_moof = true;
        let mdat = top[i + 1..].iter().find(|x| x.is(b"mdat")).map(|m| m.body);
        for c in children(b, bx.body, bx.end)? {
            if c.is(b"mfhd") {
                let mut r = Rd::at(b, c.body + 4);
                frag.sequence = r.u32()?;
            } else if c.is(b"traf") {
                parse_traf(b, bx.start, mdat, &c, init, &mut frag.samples)?;
            }
        }
    }
    if !seen_moof {
        return Err("fragment has no moof".into());
    }
    Ok(frag)
}

fn parse_traf(b: &[u8], moof_start: usize, mdat_body: Option<usize>, traf: &BoxRef, init: &InitSegment, out: &mut Vec<Sample>) -> Result<(), String> {
    let tc = children(b, traf.body, traf.end)?;
    let tfhd = need_box(&tc, b"tfhd", "traf")?;
    let mut r = Rd::at(b, tfhd.body);
    r.skip(1)?;
    let fl = r.u24()?;
    let track_id = r.u32()?;
    if fl & 0x1 != 0 {
        // base_data_offset is an absolute file offset, meaningless in a live stream; we rely on default-base-is-moof.
        r.skip(8)?;
    }
    if fl & 0x2 != 0 {
        r.skip(4)?;
    }
    let trex = init.trex.iter().find(|t| t.track_id == track_id).copied().unwrap_or_default();
    let mut def_dur = trex.default_duration;
    let mut def_size = trex.default_size;
    let mut def_flags = trex.default_flags;
    if fl & 0x8 != 0 {
        def_dur = r.u32()?;
    }
    if fl & 0x10 != 0 {
        def_size = r.u32()?;
    }
    if fl & 0x20 != 0 {
        def_flags = r.u32()?;
    }
    let (kind, ts) = match (&init.video, &init.audio) {
        (Some(v), _) if v.track_id == track_id => (TrackKind::Video, v.timescale as f64),
        (_, Some(a)) if a.track_id == track_id => (TrackKind::Audio, a.timescale as f64),
        _ => return Ok(()), // unknown track: skip
    };
    let mut dts: u64 = match find(&tc, b"tfdt") {
        Some(t) => {
            let mut r = Rd::at(b, t.body);
            let v = r.u8()?;
            r.skip(3)?;
            if v == 1 {
                r.u64()?
            } else {
                r.u32()? as u64
            }
        }
        None => 0,
    };
    let mut data_pos = mdat_body.unwrap_or(b.len());
    for t in tc.iter().filter(|x| x.is(b"trun")) {
        let mut r = Rd::at(b, t.body);
        let ver = r.u8()?;
        let tf = r.u24()?;
        let count = r.u32()?;
        if count > 100_000 {
            return Err(format!("implausible trun sample count {}", count));
        }
        if tf & 0x1 != 0 {
            let off = r.u32()? as i32 as i64;
            let p = moof_start as i64 + off;
            if p < 0 || p as usize > b.len() {
                return Err(format!("trun data_offset out of range: {}", off));
            }
            data_pos = p as usize;
        }
        let first_flags = if tf & 0x4 != 0 { Some(r.u32()?) } else { None };
        for i in 0..count {
            let dur = if tf & 0x100 != 0 { r.u32()? } else { def_dur };
            let size = if tf & 0x200 != 0 { r.u32()? } else { def_size } as usize;
            let flags = if tf & 0x400 != 0 {
                r.u32()?
            } else if i == 0 && first_flags.is_some() {
                first_flags.unwrap_or(0)
            } else {
                def_flags
            };
            let cto: i64 = if tf & 0x800 != 0 {
                let v = r.u32()?;
                if ver == 0 { v as i64 } else { v as i32 as i64 }
            } else {
                0
            };
            // checked: usize is 32-bit on wasm32 and release builds wrap, so a huge size could pass a plain `+`
            if data_pos.checked_add(size).map_or(true, |end| end > b.len()) {
                return Err(format!("sample data out of range ({}+{} > {})", data_pos, size, b.len()));
            }
            let is_keyframe = match kind {
                TrackKind::Audio => true,
                TrackKind::Video => flags & 0x0001_0000 == 0,
            };
            out.push(Sample {
                kind,
                track_id,
                dts_ms: dts as f64 * 1000.0 / ts,
                pts_ms: (dts as i64 + cto) as f64 * 1000.0 / ts,
                duration_ms: dur as f64 * 1000.0 / ts,
                is_keyframe,
                offset: data_pos,
                size,
            });
            dts += dur as u64;
            data_pos += size;
        }
    }
    Ok(())
}

/// Splits a complete fMP4 byte stream into (init, [fragments]) — used by tests and tools.
pub fn split_stream(b: &[u8]) -> Result<(Vec<u8>, Vec<Vec<u8>>), String> {
    let top = children(b, 0, b.len())?;
    let mut init = Vec::new();
    let mut frags = Vec::new();
    let mut cur: Option<Vec<u8>> = None;
    for bx in top {
        let bytes = &b[bx.start..bx.end];
        if bx.is(b"ftyp") || bx.is(b"moov") {
            init.extend_from_slice(bytes);
        } else if bx.is(b"moof") {
            cur = Some(bytes.to_vec());
        } else if bx.is(b"mdat") {
            if let Some(mut f) = cur.take() {
                f.extend_from_slice(bytes);
                frags.push(f);
            }
        }
    }
    Ok((init, frags))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real ffmpeg output: testsrc2 160x90@30 + 48k stereo AAC, -g 60 -bf 0,
    // -movflags frag_keyframe+empty_moov+default_base_moof -frag_duration 200000 (same flags as the transcoder).
    const FIXTURE: &[u8] = include_bytes!("../tests/fixture.mp4");

    #[test]
    fn parses_real_init_segment() {
        let (init_bytes, _) = split_stream(FIXTURE).unwrap();
        let init = parse_init(&init_bytes).unwrap();
        let v = init.video.as_ref().unwrap();
        assert!(v.codec.starts_with("avc1.4d"), "main profile codec string, got {}", v.codec);
        assert_eq!((v.width, v.height), (160, 90));
        assert_eq!(v.description[0], 1, "avcC configurationVersion");
        let a = init.audio.as_ref().unwrap();
        assert_eq!(a.codec, "mp4a.40.2");
        assert_eq!(a.sample_rate, 48000);
        assert_eq!(a.channels, 2);
        assert!(a.description.len() >= 2);
        assert_eq!(a.description[0] >> 3, 2, "AAC-LC object type");
        assert_eq!(init.trex.len(), 2);
    }

    #[test]
    fn parses_real_fragments_with_exact_timing() {
        let (init_bytes, frags) = split_stream(FIXTURE).unwrap();
        let init = parse_init(&init_bytes).unwrap();
        assert!(frags.len() >= 10, "expected ~200ms fragments, got {}", frags.len());
        let mut video = Vec::new();
        let mut audio = Vec::new();
        for f in &frags {
            let p = parse_fragment(f, &init).unwrap();
            for s in &p.samples {
                assert!(s.offset + s.size <= f.len());
                assert!(s.size > 0);
            }
            video.extend(p.samples.iter().filter(|s| s.kind == TrackKind::Video).cloned());
            audio.extend(p.samples.iter().filter(|s| s.kind == TrackKind::Audio).cloned());
        }
        assert_eq!(video.len(), 120, "4 s at 30 fps");
        // dts(i+1) == dts(i) + duration(i); 30 fps spacing (ffmpeg may stretch the very first frame
        // to absorb encoder start offset); no B-frames => pts == dts
        assert_eq!(video[0].dts_ms, 0.0);
        for (i, s) in video.iter().enumerate() {
            if i + 1 < video.len() {
                assert!((video[i + 1].dts_ms - s.dts_ms - s.duration_ms).abs() < 0.01, "contiguous timing at {}", i);
            }
            if i > 0 {
                assert!((s.duration_ms - 1000.0 / 30.0).abs() < 0.5, "frame {} duration {}", i, s.duration_ms);
            }
            assert!((s.pts_ms - s.dts_ms).abs() < 0.01);
            // GOP 60 => keyframes exactly at 0 s and 2 s
            assert_eq!(s.is_keyframe, i % 60 == 0, "keyframe flag of frame {}", i);
        }
        // each fragment starts at a frame boundary; a keyframe always starts a fragment
        let key_frag_starts = frags
            .iter()
            .filter(|f| parse_fragment(f, &init).unwrap().starts_with_keyframe())
            .count();
        assert!(key_frag_starts >= 2);
        // AAC: 1024 samples per frame @48k = 21.333ms
        assert!(audio.len() > 150);
        assert!((audio[1].pts_ms - audio[0].pts_ms - 21.333).abs() < 0.1);
        // H.264 sample payload is AVCC: first 4 bytes are a NAL length prefix that fits the sample
        let f0 = &frags[0];
        let p0 = parse_fragment(f0, &init).unwrap();
        let s0 = p0.samples.iter().find(|s| s.kind == TrackKind::Video).unwrap();
        let nal_len = u32::from_be_bytes([f0[s0.offset], f0[s0.offset + 1], f0[s0.offset + 2], f0[s0.offset + 3]]) as usize;
        assert!(nal_len + 4 <= s0.size);
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_init(&[0, 0, 0, 8, b'f', b'r', b'e', b'e']).is_err());
        assert!(parse_init(&[0, 0, 0, 99, b'm', b'o', b'o', b'v']).is_err());
        let init = InitSegment::default();
        assert!(parse_fragment(&[0, 0, 0, 8, b'm', b'd', b'a', b't'], &init).is_err());
    }

    #[test]
    fn esds_parsing() {
        // fullbox + ES_Descriptor(3) + DecoderConfig(4, oti 0x40) + DSI(5, 0x11 0x90)
        let body = [
            0, 0, 0, 0, 0x03, 0x19, 0x00, 0x01, 0x00, 0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x02, 0x11, 0x90, 0x06, 0x01, 0x02,
        ];
        let (oti, asc) = parse_esds(&body).unwrap();
        assert_eq!(oti, 0x40);
        assert_eq!(asc, vec![0x11, 0x90]);
    }
}
