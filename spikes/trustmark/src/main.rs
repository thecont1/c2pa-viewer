// TM1/TM2 spike harness: TrustMark Rust decoder feasibility + benchmark.
//
//   roundtrip <image> [variant] [version]   encode random bits, decode, compare
//   robust <image>                          decode survival across jpeg/resize/crop/negative
//   bench <image> [iters]                   decode latency distribution + peak RSS
//
// Models live in ./models (decoder_Q/encoder_Q …) fetched from Adobe's CDN.

use std::time::Instant;
use trustmark::{Trustmark, Variant, Version};

fn variant(name: &str) -> Variant {
    match name {
        "Q" => Variant::Q,
        "P" => Variant::P,
        "C" => Variant::C,
        "B" => Variant::B,
        other => {
            eprintln!("unknown variant {other}");
            std::process::exit(2);
        }
    }
}

fn version(name: &str) -> Version {
    match name {
        "BCH_5" | "bch5" => Version::Bch5,
        "BCH_4" | "bch4" => Version::Bch4,
        "BCH_3" | "bch3" => Version::Bch3,
        "BCH_SUPER" | "super" => Version::BchSuper,
        other => {
            eprintln!("unknown version {other}");
            std::process::exit(2);
        }
    }
}

// Deterministic pseudo-random bit string — reproducibility matters more than entropy.
fn bits(len: usize, seed: u64) -> String {
    let mut x = seed;
    (0..len)
        .map(|_| {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            if (x >> 63) == 1 { '1' } else { '0' }
        })
        .collect()
}

fn bit_errors(a: &str, b: &str) -> usize {
    // zip stops at the shorter input — a 61-bit expectation decoding as a
    // 40-bit frame must count the 21 missing bits as errors, not zero.
    a.chars().zip(b.chars()).filter(|(x, y)| x != y).count() + a.len().abs_diff(b.len())
}

fn peak_rss_kb() -> u64 {
    // mach task_info would be more precise; ru_maxrss is close enough for a spike.
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut usage);
        usage.ru_maxrss as u64 // macOS reports bytes; linux kb — spike is macOS-local, divide later
    }
}

fn jpeg_roundtrip(img: &image::DynamicImage, quality: u8) -> image::DynamicImage {
    let mut buf = std::io::Cursor::new(Vec::new());
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    img.write_with_encoder(encoder).expect("jpeg encode");
    image::load_from_memory(&buf.into_inner()).expect("jpeg decode")
}

fn resized(img: &image::DynamicImage, pct: u32) -> image::DynamicImage {
    let w = (img.width() as u32 * pct / 100).max(256);
    let h = (img.height() as u32 * pct / 100).max(256);
    img.resize(w, h, image::imageops::FilterType::Lanczos3)
}

fn center_crop(img: &image::DynamicImage, pct: u32) -> image::DynamicImage {
    let w = img.width() * pct / 100;
    let h = img.height() * pct / 100;
    let x = (img.width() - w) / 2;
    let y = (img.height() - h) / 2;
    img.crop_imm(x, y, w, h)
}

fn fmt_variant(v: Variant) -> &'static str {
    match v {
        Variant::Q => "Q",
        Variant::P => "P",
        Variant::C => "C",
        Variant::B => "B",
    }
}

fn report(tm: &Trustmark, label: &str, payload: &str, img: image::DynamicImage) {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| tm.decode(img))) {
        Ok(Ok(decoded)) => {
            let errs = bit_errors(payload, &decoded);
            println!("  {label:<28} decoded, bit errors {errs}/{}", payload.len());
        }
        Ok(Err(e)) => println!("  {label:<28} LOST: {e}"),
        Err(_) => println!("  {label:<28} PANIC in decode"),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("help");
    let image_path = args.get(2).cloned().unwrap_or_else(|| "../../fixtures/DSCF9243.jpg".into());

    match mode {
        "roundtrip" => {
            let var = variant(args.get(3).map(|s| s.as_str()).unwrap_or("Q"));
            let ver = version(args.get(4).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let input = image::open(&image_path).expect("open input");
            println!("input: {}x{}", input.width(), input.height());
            // Payload capacity is version-dependent: BchSuper 40, Bch5 61,
            // Bch4 68, Bch3 75 data bits. Overlong input errors by design.
            let payload = bits(ver.data_bits() as usize, 42);
            let encoded = tm.encode(payload.clone(), input, 0.95).expect("encode");
            let decoded = tm.decode(encoded).expect("decode");
            println!("payload:  {payload}");
            println!("decoded:  {decoded}");
            println!("bit errors: {} / {}", bit_errors(&payload, &decoded), payload.len());
        }
        "probe-clean" => {
            // Negative control: decode an image that carries no watermark.
            let var = variant(args.get(3).map(|s| s.as_str()).unwrap_or("Q"));
            let ver = version(args.get(4).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let input = image::open(&image_path).expect("open input");
            match tm.decode(input) {
                Ok(bits) => println!("FALSE-POSITIVE-CANDIDATE decoded bits: {bits}"),
                Err(trustmark::Error::CorruptWatermark) => println!("clean rejection (correct): watermark is corrupt or missing"),
                Err(e) => {
                    println!("OPERATIONAL-ERROR — probe did not complete, not a clean rejection: {e}");
                    std::process::exit(1);
                }
            }
        }
        "robust" => {
            let var = variant(args.get(3).map(|s| s.as_str()).unwrap_or("Q"));
            let ver = version(args.get(4).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let input = image::open(&image_path).expect("open input");
            let payload = bits(ver.data_bits() as usize, 42);
            let encoded = tm.encode(payload.clone(), input.clone(), 0.95).expect("encode");
            println!("robustness sweep ({var:?}/{ver}) — payload {} bits", payload.len());
            report(&tm, "in-memory (lossless)", &payload, encoded.clone());
            report(&tm, "jpeg q95", &payload, jpeg_roundtrip(&encoded, 95));
            report(&tm, "jpeg q85", &payload, jpeg_roundtrip(&encoded, 85));
            report(&tm, "jpeg q70", &payload, jpeg_roundtrip(&encoded, 70));
            report(&tm, "jpeg q50", &payload, jpeg_roundtrip(&encoded, 50));
            report(&tm, "resize 75%", &payload, resized(&encoded, 75));
            report(&tm, "resize 50%", &payload, resized(&encoded, 50));
            report(&tm, "resize 25%", &payload, resized(&encoded, 25));
            report(&tm, "center crop 90%", &payload, center_crop(&encoded, 90));
            report(&tm, "center crop 75%", &payload, center_crop(&encoded, 75));
            report(&tm, "jpeg q85 + resize 75%", &payload, resized(&jpeg_roundtrip(&encoded, 85), 75));
        }
        "bench" => {
            // TM2 seed: model-load time, per-decode latency distribution, RSS delta.
            let var = variant(args.get(3).map(|s| s.as_str()).unwrap_or("Q"));
            let ver = version(args.get(4).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let iters: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(10);
            if iters == 0 {
                eprintln!("bench requires at least 1 iteration (got 0) — the warmup decode carries no measurement");
                std::process::exit(2);
            }
            let rss0 = peak_rss_kb();
            let t0 = Instant::now();
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let load_ms = t0.elapsed().as_millis();
            let rss_after_load = peak_rss_kb();
            let input = image::open(&image_path).expect("open input");
            let payload = bits(ver.data_bits() as usize, 42);
            let encoded = tm.encode(payload.clone(), input, 0.95).expect("encode");
            // decode the encoded (positive) image iters times; first is warmup
            let mut latencies = Vec::new();
            for i in 0..=iters {
                let t = Instant::now();
                let r = tm.decode(encoded.clone()).expect("decode");
                let ms = t.elapsed().as_secs_f64() * 1000.0;
                if i > 0 { latencies.push(ms); }
                if i == 0 && r != payload { println!("  warning: bit errors {}", bit_errors(&payload, &r)); }
            }
            latencies.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let pct = |p: f64| latencies[((latencies.len() as f64 - 1.0) * p) as usize];
            let rss_after_decode = peak_rss_kb();
            println!("bench {var:?}/{ver} on {image_path}");
            println!("  model load:    {load_ms} ms");
            println!("  decode p50:    {:.0} ms", pct(0.5));
            println!("  decode p95:    {:.0} ms", pct(0.95));
            println!("  decode max:    {:.0} ms", latencies.last().unwrap());
            println!("  rss baseline:  {:.0} MB", rss0 as f64 / 1048576.0);
            println!("  rss post-load: {:.0} MB (+{:.0})", rss_after_load as f64 / 1048576.0, (rss_after_load - rss0) as f64 / 1048576.0);
            println!("  rss post-decode: {:.0} MB (+{:.0})", rss_after_decode as f64 / 1048576.0, (rss_after_decode - rss_after_load) as f64 / 1048576.0);
        }
        "cross" => {
            // Encode with the first variant, attempt decode with every variant.
            // Detection must know whether one watermark trips several decoders.
            let ver = version(args.get(3).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let input = image::open(&image_path).expect("open input");
            let payload = bits(ver.data_bits() as usize, 42);
            let tm_q = Trustmark::new("./models", Variant::Q, ver).expect("Q load");
            let encoded = tm_q.encode(payload.clone(), input, 0.95).expect("encode with Q");
            println!("cross-variant decode of a Q-encoded image ({ver}):");
            for v in [Variant::Q, Variant::P, Variant::C, Variant::B] {
                let tm = match v {
                    Variant::Q => &tm_q,
                    _ => &Trustmark::new("./models", v, ver).expect("variant load"),
                };
                // need owned for non-Q; use a hack: reload
                let tm_owned;
                let tm_ref = if matches!(v, Variant::Q) { &tm_q } else {
                    tm_owned = Trustmark::new("./models", v, ver).expect("variant load");
                    &tm_owned
                };
                let _ = tm;
                match tm_ref.decode(encoded.clone()) {
                    Ok(d) => println!("  {v:?}: decoded {} bit errors", bit_errors(&payload, &d)),
                    Err(e) => println!("  {v:?}: rejected ({e})"),
                }
            }
        }
        "bench-clean" => {
            // Rejection latency — the production common case is an unwatermarked image.
            let var = variant(args.get(3).map(|s| s.as_str()).unwrap_or("Q"));
            let ver = version(args.get(4).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let iters: usize = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(10);
            if iters == 0 {
                eprintln!("bench requires at least 1 iteration (got 0) — the warmup decode carries no measurement");
                std::process::exit(2);
            }
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let input = image::open(&image_path).expect("open input");
            let mut latencies = Vec::new();
            for i in 0..=iters {
                let t = Instant::now();
                let r = tm.decode(input.clone());
                let ms = t.elapsed().as_secs_f64() * 1000.0;
                // Classification precedes measurement in EVERY iteration, not
                // just the warmup: an operational error means the decode never
                // ran its course, so its elapsed time is not a rejection
                // measurement — recording it would let a broken decoder report
                // percentiles for work it did not do.
                let outcome = match &r {
                    Ok(_) => "FALSE POSITIVE",
                    Err(trustmark::Error::CorruptWatermark) => "rejected (completed negative)",
                    Err(e) => {
                        println!("  decode iteration {i} outcome: OPERATIONAL-ERROR — not a rejection measurement: {e}");
                        std::process::exit(1);
                    }
                };
                if i == 0 {
                    println!("  first decode outcome: {outcome}");
                }
                if i > 0 { latencies.push(ms); }
            }
            latencies.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let pct = |p: f64| latencies[((latencies.len() as f64 - 1.0) * p) as usize];
            println!("bench-clean {var:?}/{ver}: reject p50 {:.0} ms, p95 {:.0} ms, max {:.0} ms", pct(0.5), pct(0.95), latencies.last().unwrap());
        }
        "corpus" => {
            // TM2 benchmark gate: sweep a directory of clean probes with all
            // four decoders; then watermark positives in-memory, recompress
            // them to jpeg q85, and confirm detection. Outputs JSON to stdout.
            let dir = image_path.clone(); // second arg is the corpus dir here
            let ver = version(args.get(3).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let mut files: Vec<_> = std::fs::read_dir(&dir).expect("read corpus dir")
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| matches!(p.extension().and_then(|x| x.to_str()), Some("jpg") | Some("jpeg") | Some("png")))
                .collect();
            files.sort();
            println!("corpus: {} probes, version {}", files.len(), ver);

            let variants = [Variant::Q, Variant::P, Variant::C, Variant::B];
            let mut results = serde_json::Map::new();
            let mut total_decode_ms = 0.0f64;
            let mut decode_count = 0usize;
            let mut false_positives = Vec::new();
            let mut operational_errors: Vec<String> = Vec::new();

            for v in variants {
                let tm = Trustmark::new("./models", v, ver).expect("variant load");
                let mut lat = Vec::new();
                for f in &files {
                    let img = match image::open(f) {
                        Ok(i) => i,
                        Err(_) => continue,
                    };
                    let t = Instant::now();
                    let r = tm.decode(img);
                    let ms = t.elapsed().as_secs_f64() * 1000.0;
                    lat.push(ms);
                    total_decode_ms += ms;
                    decode_count += 1;
                    match r {
                        Ok(bits_out) => {
                            false_positives.push(format!("{} {} bits={}", f.display(), fmt_variant(v), &bits_out[..16.min(bits_out.len())]));
                        }
                        // CorruptWatermark is the decoder's completed negative —
                        // the only outcome that counts as a clean probe. Every
                        // other error is operational (inference failure,
                        // poisoned session): the probe never completed, and
                        // counting it as clean would let a broken decoder
                        // report a perfect false-positive rate.
                        Err(trustmark::Error::CorruptWatermark) => {}
                        Err(e) => {
                            operational_errors.push(format!("{} {}: {e}", f.display(), fmt_variant(v)));
                        }
                    }
                }
                lat.sort_by(|a, b| a.partial_cmp(b).unwrap());
                let pct = |p: f64| lat[((lat.len() as f64 - 1.0) * p) as usize];
                let mut row = serde_json::Map::new();
                row.insert("probes".into(), lat.len().into());
                row.insert("p50_ms".into(), (pct(0.5) * 10.0).round().into());
                row.insert("p95_ms".into(), (pct(0.95) * 10.0).round().into());
                row.insert("max_ms".into(), (lat.last().unwrap() * 10.0).round().into());
                results.insert(fmt_variant(v).into(), serde_json::Value::Object(row));
                eprintln!("  {} done: p50 {:.0}ms over {} probes", fmt_variant(v), pct(0.5), lat.len());
            }

            // positive control: watermark 12 probes spread across the corpus,
            // jpeg q85 roundtrip, confirm 100% detection with Q
            let tm = Trustmark::new("./models", Variant::Q, ver).expect("Q reload");
            let step = (files.len() / 12).max(1);
            let mut detected = 0usize;
            let mut attempted = 0usize;
            let mut pos_ms = Vec::new();
            for f in files.iter().step_by(step).take(12) {
                // Count the control when it is selected, not after the
                // fallible preparation: an encode or open failure is a FAILED
                // control, not a missing one — otherwise 11/11 can report as
                // perfect when one preparation silently errored.
                attempted += 1;
                let payload = bits(ver.data_bits() as usize, 1000 + attempted as u64);
                let img = match image::open(f) {
                    Ok(i) => i,
                    Err(e) => { eprintln!("  positive control prep failed (open {}): {}", f.display(), e); continue }
                };
                let encoded = match tm.encode(payload.clone(), img, 0.95) {
                    Ok(e) => e,
                    Err(e) => { eprintln!("  positive control prep failed (encode): {e}"); continue }
                };
                let compressed = jpeg_roundtrip(&encoded, 85);
                let t = Instant::now();
                match tm.decode(compressed) {
                    Ok(d) => {
                        pos_ms.push(t.elapsed().as_secs_f64() * 1000.0);
                        if d == payload { detected += 1; }
                    }
                    // CorruptWatermark is a completed negative — the watermark
                    // genuinely did not survive the roundtrip; that is a FAILED
                    // positive control, already counted by omission from
                    // `detected`. Anything else is operational: the decoder
                    // itself broke, the control never completed, and the gate
                    // must fail rather than report a quietly degraded rate.
                    Err(trustmark::Error::CorruptWatermark) => {}
                    Err(e) => {
                        operational_errors.push(format!("positive-control {}: {e}", f.display()));
                    }
                }
            }

            let mut report = serde_json::Map::new();
            report.insert("corpus_probes".into(), files.len().into());
            report.insert("version".into(), format!("{ver}").into());
            report.insert("per_variant".into(), serde_json::Value::Object(results));
            report.insert("false_positives".into(), false_positives.clone().into());
            report.insert("false_positive_count".into(), false_positives.len().into());
            report.insert("operational_errors".into(), operational_errors.clone().into());
            report.insert("operational_error_count".into(), operational_errors.len().into());
            report.insert("positive_control".into(), {
                let mut pc = serde_json::Map::new();
                pc.insert("attempted".into(), attempted.into());
                pc.insert("detected_exact".into(), detected.into());
                serde_json::Value::Object(pc)
            });
            report.insert("peak_rss_mb".into(), (peak_rss_kb() as f64 / 1048576.0).round().into());
            println!("{}", serde_json::to_string_pretty(&serde_json::Value::Object(report)).unwrap());
            if !operational_errors.is_empty() {
                eprintln!(
                    "GATE-FAIL: {} operational decode error(s) — the false-positive count is not meaningful",
                    operational_errors.len()
                );
                std::process::exit(1);
            }
        }
        "encode" => {
            // encode <image> <out.png> <bits-or-len> — writes a watermarked PNG.
            // Used to build genuinely watermarked fixtures for TM3 end-to-end tests.
            let out_path = args.get(3).cloned().unwrap_or_else(|| "/tmp/wm.png".into());
            let ver = version(args.get(5).map(|s| s.as_str()).unwrap_or("BCH_5"));
            let payload = match args.get(4).map(|s| s.as_str()) {
                Some(b) if b.chars().all(|c| c == '0' || c == '1') => b.to_string(),
                _ => bits(ver.data_bits() as usize, 42),
            };
            let var = variant(args.get(6).map(|s| s.as_str()).unwrap_or("Q"));
            let tm = Trustmark::new("./models", var, ver).expect("model load");
            let input = image::open(&image_path).expect("open input");
            let encoded = tm.encode(payload.clone(), input, 0.95).expect("encode");
            encoded.to_rgba8().save(&out_path).expect("save");
            println!("encoded {var:?}/{ver} payload {payload}");
            println!("wrote {out_path}");
        }
        other => {
            eprintln!("unknown mode {other} — roundtrip|probe-clean|robust|bench|bench-clean|cross|corpus|encode");
            std::process::exit(2);
        }
    }
}
