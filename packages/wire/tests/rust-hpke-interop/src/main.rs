use std::io::{self, Read};

use hpke::aead::AesGcm128;
use hpke::kdf::HkdfSha256;
use hpke::kem::DhP256HkdfSha256;
use hpke::{Deserializable, Kem as KemTrait, OpModeR, OpModeS, Serializable, single_shot_open, single_shot_seal};
use serde::{Deserialize, Serialize};

type Kem = DhP256HkdfSha256;
type Kdf = HkdfSha256;
type Aead = AesGcm128;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Keygen,
    Seal {
        recipient_pk_hex: String,
        info_hex: String,
        aad_hex: String,
        pt_hex: String,
    },
    Open {
        recipient_sk_hex: String,
        enc_hex: String,
        info_hex: String,
        aad_hex: String,
        ct_hex: String,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Response {
    Keygen { sk_hex: String, pk_hex: String },
    Seal { enc_hex: String, ct_hex: String },
    Open { pt_hex: String },
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex(input: &str) -> Result<Vec<u8>, String> {
    if !input.len().is_multiple_of(2) {
        return Err("hex string must have even length".into());
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(format!("invalid hex byte: 0x{byte:02x}")),
    }
}

fn seal_base(
    recipient_pk: &[u8],
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let pk_r = <Kem as KemTrait>::PublicKey::from_bytes(recipient_pk)
        .map_err(|e| format!("invalid recipient public key: {e:?}"))?;
    let (enc, ciphertext) = single_shot_seal::<Aead, Kdf, Kem>(
        &OpModeS::Base,
        &pk_r,
        info,
        plaintext,
        aad,
    )
    .map_err(|e| format!("rust-hpke seal failed: {e:?}"))?;
    Ok((enc.to_bytes().to_vec(), ciphertext))
}

fn open_base(
    recipient_sk: &[u8],
    enc: &[u8],
    info: &[u8],
    aad: &[u8],
    ciphertext_and_tag: &[u8],
) -> Result<Vec<u8>, String> {
    let sk_r = <Kem as KemTrait>::PrivateKey::from_bytes(recipient_sk)
        .map_err(|e| format!("invalid recipient private key: {e:?}"))?;
    let encapped = <Kem as KemTrait>::EncappedKey::from_bytes(enc)
        .map_err(|e| format!("invalid encapsulated key: {e:?}"))?;
    single_shot_open::<Aead, Kdf, Kem>(
        &OpModeR::Base,
        &sk_r,
        &encapped,
        info,
        ciphertext_and_tag,
        aad,
    )
    .map_err(|e| format!("rust-hpke open failed: {e:?}"))
}

fn handle(req: Request) -> Result<Response, String> {
    match req {
        Request::Keygen => {
            let (sk, pk) = Kem::gen_keypair();
            Ok(Response::Keygen {
                sk_hex: encode_hex(&sk.to_bytes()),
                pk_hex: encode_hex(&pk.to_bytes()),
            })
        }
        Request::Seal {
            recipient_pk_hex,
            info_hex,
            aad_hex,
            pt_hex,
        } => {
            let (enc, ct) = seal_base(
                &decode_hex(&recipient_pk_hex)?,
                &decode_hex(&info_hex)?,
                &decode_hex(&aad_hex)?,
                &decode_hex(&pt_hex)?,
            )?;
            Ok(Response::Seal {
                enc_hex: encode_hex(&enc),
                ct_hex: encode_hex(&ct),
            })
        }
        Request::Open {
            recipient_sk_hex,
            enc_hex,
            info_hex,
            aad_hex,
            ct_hex,
        } => {
            let pt = open_base(
                &decode_hex(&recipient_sk_hex)?,
                &decode_hex(&enc_hex)?,
                &decode_hex(&info_hex)?,
                &decode_hex(&aad_hex)?,
                &decode_hex(&ct_hex)?,
            )?;
            Ok(Response::Open {
                pt_hex: encode_hex(&pt),
            })
        }
    }
}

fn main() {
    let mut input = String::new();
    if let Err(err) = io::stdin().read_to_string(&mut input) {
        eprintln!("failed to read stdin: {err}");
        std::process::exit(1);
    }
    let req: Request = match serde_json::from_str(&input) {
        Ok(req) => req,
        Err(err) => {
            eprintln!("invalid JSON request: {err}");
            std::process::exit(1);
        }
    };
    match handle(req) {
        Ok(resp) => {
            let json = serde_json::to_string(&resp).expect("serialize response");
            println!("{json}");
        }
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Rfc9180Fixture {
        info: String,
        sk_rm: String,
        enc: String,
        encryptions: Vec<Rfc9180Encryption>,
    }

    #[derive(Deserialize)]
    struct Rfc9180Encryption {
        sequence: u64,
        pt: String,
        aad: String,
        ct: String,
    }

    #[test]
    fn opens_rfc9180_a31_sequence_zero() {
        let raw = include_str!("../../../src/__tests__/fixtures/rfc9180-a3-1-base.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("valid RFC 9180 JSON");
        let fixture = Rfc9180Fixture {
            info: parsed["info"].as_str().unwrap().to_owned(),
            sk_rm: parsed["skRm"].as_str().unwrap().to_owned(),
            enc: parsed["enc"].as_str().unwrap().to_owned(),
            encryptions: serde_json::from_value(parsed["encryptions"].clone()).unwrap(),
        };
        let first = fixture.encryptions.iter().find(|e| e.sequence == 0).unwrap();
        let opened = open_base(
            &decode_hex(&fixture.sk_rm).unwrap(),
            &decode_hex(&fixture.enc).unwrap(),
            &decode_hex(&fixture.info).unwrap(),
            &decode_hex(&first.aad).unwrap(),
            &decode_hex(&first.ct).unwrap(),
        )
        .expect("rust-hpke opens RFC 9180 A.3.1 seq 0");
        assert_eq!(encode_hex(&opened), first.pt);
    }

    #[test]
    fn round_trips_and_rejects_tampering() {
        let (sk, pk) = Kem::gen_keypair();
        let sk_bytes = sk.to_bytes();
        let pk_bytes = pk.to_bytes();
        let info = b"rust-hpke-self-test-info";
        let aad = b"rust-hpke-self-test-aad";
        let pt = b"rust-hpke-self-test-plaintext";
        let (enc, mut ct) = seal_base(&pk_bytes, info, aad, pt).unwrap();
        let opened = open_base(&sk_bytes, &enc, info, aad, &ct).unwrap();
        assert_eq!(opened, pt);

        // Flip last tag bit and confirm authentication fails.
        *ct.last_mut().unwrap() ^= 1;
        assert!(open_base(&sk_bytes, &enc, info, aad, &ct).is_err());
    }
}
