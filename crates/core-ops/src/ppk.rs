//! Native PuTTY PPK v2/v3 private-key loader (adapted from MeatShell).
//!
//! PPK files are HMAC-authenticated before their private blob is translated into
//! an in-memory OpenSSH key representation understood by `ssh-key` / `russh`.
//! No converted private key is ever written to disk.

use aes::Aes256;
use argon2::{Algorithm as ArgonAlgorithm, Argon2, Params, Version};
use base64::Engine as _;
use cbc::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};
use hmac::{Hmac, Mac};
use russh::keys::ssh_key::PrivateKey;
use sha1::{Digest as _, Sha1};
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

use crate::error::OpsError;

type Aes256CbcDec = cbc::Decryptor<Aes256>;

const PPK_PREFIX: &[u8] = b"PuTTY-User-Key-File-";
const MAX_PPK_SIZE: usize = 16 * 1024 * 1024;
const MAX_ARGON_MEMORY_KIB: u32 = 1024 * 1024;
const MAX_ARGON_PASSES: u32 = 1000;
const MAX_ARGON_PARALLELISM: u32 = 64;

#[derive(Debug)]
struct Ppk {
    version: u8,
    algorithm: String,
    encryption: String,
    comment: String,
    public: Vec<u8>,
    private: Zeroizing<Vec<u8>>,
    mac: Vec<u8>,
    derivation: Option<ArgonSettings>,
}

#[derive(Debug)]
struct ArgonSettings {
    algorithm: ArgonAlgorithm,
    memory_kib: u32,
    passes: u32,
    parallelism: u32,
    salt: Vec<u8>,
}

fn ppk_err(msg: impl Into<String>) -> OpsError {
    OpsError::KeyLoadFailed(msg.into())
}

/// Returns `true` if `input` begins with a PuTTY PPK header (ignoring leading ASCII whitespace).
pub fn is_ppk(input: &[u8]) -> bool {
    input
        .iter()
        .copied()
        .skip_while(|byte| byte.is_ascii_whitespace())
        .take(PPK_PREFIX.len())
        .eq(PPK_PREFIX.iter().copied())
}

/// Decodes a PuTTY PPK v2 or v3 private key entirely in memory and verifies its MAC
/// before translating it into an OpenSSH [`PrivateKey`].
pub fn decode_ppk(input: &[u8], passphrase: &str) -> Result<PrivateKey, OpsError> {
    let mut ppk = parse_ppk(input)?;
    decrypt_private_blob(&mut ppk, passphrase)?;
    verify_mac(&ppk, passphrase)?;
    ppk_to_openssh(&ppk)
}

fn parse_ppk(input: &[u8]) -> Result<Ppk, OpsError> {
    if input.len() > MAX_PPK_SIZE {
        return Err(ppk_err("PPK file is too large"));
    }
    let text = std::str::from_utf8(input)
        .map_err(|_| ppk_err("PPK file is not valid UTF-8 text"))?;
    let mut lines = text.lines().map(|line| line.trim_end_matches('\r'));

    let first = lines.next().ok_or_else(|| ppk_err("empty PPK file"))?;
    let first = first
        .strip_prefix("PuTTY-User-Key-File-")
        .ok_or_else(|| ppk_err("not a PuTTY private key (expected PuTTY-User-Key-File-2 or -3)"))?;
    let (version, algorithm) = first
        .split_once(':')
        .ok_or_else(|| ppk_err("invalid PPK version header"))?;
    let version = version
        .trim()
        .parse::<u8>()
        .map_err(|_| ppk_err("invalid PPK version"))?;
    if !matches!(version, 2 | 3) {
        return Err(ppk_err(format!(
            "unsupported PPK version {version}; only versions 2 and 3 are supported"
        )));
    }
    let algorithm = algorithm.trim().to_string();
    let encryption = header_value(lines.next(), "Encryption")?.to_string();
    if !matches!(encryption.as_str(), "none" | "aes256-cbc") {
        return Err(ppk_err(format!("unsupported PPK encryption: {encryption}")));
    }
    let comment = header_value(lines.next(), "Comment")?.to_string();
    let public_lines = parse_count_header(lines.next(), "Public-Lines")?;
    let public = decode_base64_lines(&mut lines, public_lines, "public")?;

    let derivation = if version == 3 && encryption != "none" {
        let algorithm = match header_value(lines.next(), "Key-Derivation")? {
            "Argon2d" => ArgonAlgorithm::Argon2d,
            "Argon2i" => ArgonAlgorithm::Argon2i,
            "Argon2id" => ArgonAlgorithm::Argon2id,
            other => {
                return Err(ppk_err(format!("unsupported PPK key derivation: {other}")));
            }
        };
        let memory_kib = parse_u32_header(lines.next(), "Argon2-Memory")?;
        let passes = parse_u32_header(lines.next(), "Argon2-Passes")?;
        let parallelism = parse_u32_header(lines.next(), "Argon2-Parallelism")?;
        if memory_kib == 0 || memory_kib > MAX_ARGON_MEMORY_KIB {
            return Err(ppk_err(format!(
                "unsafe PPK Argon2 memory setting: {memory_kib} KiB"
            )));
        }
        if passes == 0 || passes > MAX_ARGON_PASSES {
            return Err(ppk_err(format!("unsafe PPK Argon2 pass count: {passes}")));
        }
        if parallelism == 0 || parallelism > MAX_ARGON_PARALLELISM {
            return Err(ppk_err(format!(
                "unsafe PPK Argon2 parallelism: {parallelism}"
            )));
        }
        let salt = decode_hex(header_value(lines.next(), "Argon2-Salt")?)
            .map_err(|e| ppk_err(format!("invalid PPK Argon2 salt: {e}")))?;
        Some(ArgonSettings {
            algorithm,
            memory_kib,
            passes,
            parallelism,
            salt,
        })
    } else {
        None
    };

    let private_lines = parse_count_header(lines.next(), "Private-Lines")?;
    let private = Zeroizing::new(decode_base64_lines(&mut lines, private_lines, "private")?);
    let mac = decode_hex(header_value(lines.next(), "Private-MAC")?)
        .map_err(|e| ppk_err(format!("invalid PPK private MAC: {e}")))?;

    Ok(Ppk {
        version,
        algorithm,
        encryption,
        comment,
        public,
        private,
        mac,
        derivation,
    })
}

fn header_value<'a>(line: Option<&'a str>, name: &str) -> Result<&'a str, OpsError> {
    let line = line.ok_or_else(|| ppk_err(format!("missing PPK {name} header")))?;
    let (actual, value) = line
        .split_once(':')
        .ok_or_else(|| ppk_err(format!("invalid PPK {name} header")))?;
    if actual != name {
        return Err(ppk_err(format!(
            "expected PPK {name} header, found {actual}"
        )));
    }
    Ok(value.trim_start())
}

fn parse_count_header(line: Option<&str>, name: &str) -> Result<usize, OpsError> {
    header_value(line, name)?
        .parse::<usize>()
        .map_err(|_| ppk_err(format!("invalid PPK {name} count")))
}

fn parse_u32_header(line: Option<&str>, name: &str) -> Result<u32, OpsError> {
    header_value(line, name)?
        .parse::<u32>()
        .map_err(|_| ppk_err(format!("invalid PPK {name} value")))
}

fn decode_base64_lines<'a>(
    lines: &mut impl Iterator<Item = &'a str>,
    count: usize,
    section: &str,
) -> Result<Vec<u8>, OpsError> {
    if count > MAX_PPK_SIZE / 4 {
        return Err(ppk_err(format!(
            "PPK {section} section contains too many lines"
        )));
    }
    let mut encoded = String::new();
    for _ in 0..count {
        let next = lines
            .next()
            .ok_or_else(|| ppk_err(format!("truncated PPK {section} section")))?;
        encoded.push_str(next.trim());
    }
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| ppk_err(format!("invalid base64 in PPK {section} section: {e}")))
}

fn decrypt_private_blob(ppk: &mut Ppk, passphrase: &str) -> Result<(), OpsError> {
    if ppk.encryption == "none" {
        return Ok(());
    }
    if passphrase.is_empty() {
        return Err(ppk_err(
            "this PuTTY private key is encrypted; enter its passphrase",
        ));
    }
    if ppk.private.is_empty() || !ppk.private.len().is_multiple_of(16) {
        return Err(ppk_err("invalid encrypted PPK private-data length"));
    }

    let (mut key, mut iv, mut mac_key) = derive_keys(ppk, passphrase)?;
    let res = Aes256CbcDec::new((&key).into(), (&iv).into())
        .decrypt_padded_mut::<NoPadding>(&mut ppk.private)
        .map_err(|_| ppk_err("failed to decrypt PPK private data"));
    key.zeroize();
    iv.zeroize();
    mac_key.zeroize();
    res?;
    Ok(())
}

type DerivedPpkKeys = ([u8; 32], [u8; 16], Zeroizing<Vec<u8>>);

fn derive_keys(ppk: &Ppk, passphrase: &str) -> Result<DerivedPpkKeys, OpsError> {
    if ppk.version == 2 {
        let mut material = Zeroizing::new(Vec::with_capacity(40));
        for sequence in 0_u32..2 {
            let mut hash = Sha1::new();
            hash.update(sequence.to_be_bytes());
            hash.update(passphrase.as_bytes());
            material.extend_from_slice(&hash.finalize());
        }
        let mut key = [0_u8; 32];
        key.copy_from_slice(&material[..32]);
        let mut mac_hash = Sha1::new();
        mac_hash.update(b"putty-private-key-file-mac-key");
        mac_hash.update(passphrase.as_bytes());
        return Ok((key, [0_u8; 16], Zeroizing::new(mac_hash.finalize().to_vec())));
    }

    if ppk.encryption == "none" {
        return Ok(([0_u8; 32], [0_u8; 16], Zeroizing::new(Vec::new())));
    }
    let settings = ppk
        .derivation
        .as_ref()
        .ok_or_else(|| ppk_err("encrypted PPKv3 is missing Argon2 settings"))?;
    let params = Params::new(
        settings.memory_kib,
        settings.passes,
        settings.parallelism,
        Some(80),
    )
    .map_err(|error| ppk_err(format!("invalid PPK Argon2 parameters: {error}")))?;
    let argon = Argon2::new(settings.algorithm, Version::V0x13, params);
    let mut material = Zeroizing::new([0_u8; 80]);
    argon
        .hash_password_into(passphrase.as_bytes(), &settings.salt, &mut *material)
        .map_err(|error| ppk_err(format!("failed to derive PPK encryption key: {error}")))?;
    let mut key = [0_u8; 32];
    let mut iv = [0_u8; 16];
    key.copy_from_slice(&material[..32]);
    iv.copy_from_slice(&material[32..48]);
    Ok((key, iv, Zeroizing::new(material[48..].to_vec())))
}

fn verify_mac(ppk: &Ppk, passphrase: &str) -> Result<(), OpsError> {
    let mut authenticated = Zeroizing::new(Vec::new());
    push_string(&mut authenticated, ppk.algorithm.as_bytes())?;
    push_string(&mut authenticated, ppk.encryption.as_bytes())?;
    push_string(&mut authenticated, ppk.comment.as_bytes())?;
    push_string(&mut authenticated, &ppk.public)?;
    push_string(&mut authenticated, &ppk.private)?;

    let (mut enc_key, mut iv, mac_key) = derive_keys(ppk, passphrase)?;
    enc_key.zeroize();
    iv.zeroize();

    let valid = if ppk.version == 2 {
        let mut mac =
            Hmac::<Sha1>::new_from_slice(&mac_key).map_err(|_| ppk_err("invalid HMAC key"))?;
        mac.update(&authenticated);
        mac.verify_slice(&ppk.mac).is_ok()
    } else {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&mac_key).map_err(|_| ppk_err("invalid HMAC key"))?;
        mac.update(&authenticated);
        mac.verify_slice(&ppk.mac).is_ok()
    };
    if !valid {
        return Err(ppk_err(
            "PuTTY private key passphrase is incorrect or the key file is damaged",
        ));
    }
    Ok(())
}

fn ppk_to_openssh(ppk: &Ppk) -> Result<PrivateKey, OpsError> {
    let public = PublicParts::parse(&ppk.public, &ppk.algorithm)?;
    let private = PrivateParts::parse(&ppk.private, &ppk.algorithm)?;

    let mut key_fields = Zeroizing::new(Vec::new());
    push_string(&mut key_fields, ppk.algorithm.as_bytes())?;
    match (public, private) {
        (PublicParts::Rsa { e, n }, PrivateParts::Rsa { d, p, q, iqmp }) => {
            key_fields.extend_from_slice(n);
            key_fields.extend_from_slice(e);
            key_fields.extend_from_slice(d);
            key_fields.extend_from_slice(iqmp);
            key_fields.extend_from_slice(p);
            key_fields.extend_from_slice(q);
        }
        (PublicParts::Ecdsa { curve, point }, PrivateParts::Ecdsa { exponent }) => {
            key_fields.extend_from_slice(curve);
            key_fields.extend_from_slice(point);
            key_fields.extend_from_slice(exponent);
        }
        (PublicParts::Ed25519 { public }, PrivateParts::Ed25519 { exponent }) => {
            key_fields.extend_from_slice(public);
            let public_value = string_value(public)?;
            let mut seed = normalize_integer(string_value(exponent)?, 32)?;
            let mut combined = Zeroizing::new(Vec::with_capacity(64));
            combined.extend_from_slice(&seed);
            combined.extend_from_slice(public_value);
            push_string(&mut key_fields, &combined)?;
            seed.zeroize();
        }
        _ => {
            return Err(ppk_err(
                "PPK public and private key algorithms do not match",
            ));
        }
    }

    let check = 0x4d53_5050_u32;
    let mut private_block = Zeroizing::new(Vec::new());
    private_block.extend_from_slice(&check.to_be_bytes());
    private_block.extend_from_slice(&check.to_be_bytes());
    private_block.extend_from_slice(&key_fields);
    push_string(&mut private_block, ppk.comment.as_bytes())?;
    let block_size = 8;
    let padding = (block_size - private_block.len() % block_size) % block_size;
    for byte in 1..=padding {
        private_block.push(byte as u8);
    }

    let mut openssh = Zeroizing::new(Vec::new());
    openssh.extend_from_slice(b"openssh-key-v1\0");
    push_string(&mut openssh, b"none")?;
    push_string(&mut openssh, b"none")?;
    push_string(&mut openssh, b"")?;
    openssh.extend_from_slice(&1_u32.to_be_bytes());
    push_string(&mut openssh, &ppk.public)?;
    push_string(&mut openssh, &private_block)?;

    PrivateKey::from_bytes(&openssh)
        .map_err(|e| ppk_err(format!("converted PPK contains invalid key material: {e}")))
}

enum PublicParts<'a> {
    Rsa { e: &'a [u8], n: &'a [u8] },
    Ecdsa { curve: &'a [u8], point: &'a [u8] },
    Ed25519 { public: &'a [u8] },
}

impl<'a> PublicParts<'a> {
    fn parse(blob: &'a [u8], expected: &str) -> Result<Self, OpsError> {
        let mut reader = WireReader::new(blob);
        let algorithm = reader.field()?;
        if string_value(algorithm)? != expected.as_bytes() {
            return Err(ppk_err("PPK public key algorithm does not match its header"));
        }
        let result = match expected {
            "ssh-rsa" => Self::Rsa {
                e: reader.field()?,
                n: reader.field()?,
            },
            "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => Self::Ecdsa {
                curve: reader.field()?,
                point: reader.field()?,
            },
            "ssh-ed25519" => Self::Ed25519 {
                public: reader.field()?,
            },
            "ssh-dss" => {
                return Err(ppk_err(
                    "DSA PPK keys are not supported by this SSH backend",
                ));
            }
            "ssh-ed448" => {
                return Err(ppk_err(
                    "Ed448 PPK keys are not supported by this SSH backend",
                ));
            }
            other => {
                return Err(ppk_err(format!("unsupported PPK key algorithm: {other}")));
            }
        };
        reader.finish()?;
        Ok(result)
    }
}

enum PrivateParts<'a> {
    Rsa {
        d: &'a [u8],
        p: &'a [u8],
        q: &'a [u8],
        iqmp: &'a [u8],
    },
    Ecdsa {
        exponent: &'a [u8],
    },
    Ed25519 {
        exponent: &'a [u8],
    },
}

impl<'a> PrivateParts<'a> {
    fn parse(blob: &'a [u8], algorithm: &str) -> Result<Self, OpsError> {
        let mut reader = WireReader::new(blob);
        match algorithm {
            "ssh-rsa" => Ok(Self::Rsa {
                d: reader.field()?,
                p: reader.field()?,
                q: reader.field()?,
                iqmp: reader.field()?,
            }),
            "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => {
                Ok(Self::Ecdsa {
                    exponent: reader.field()?,
                })
            }
            "ssh-ed25519" => Ok(Self::Ed25519 {
                exponent: reader.field()?,
            }),
            other => Err(ppk_err(format!("unsupported PPK key algorithm: {other}"))),
        }
    }
}

struct WireReader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> WireReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn field(&mut self) -> Result<&'a [u8], OpsError> {
        let start = self.offset;
        let end_len = start
            .checked_add(4)
            .ok_or_else(|| ppk_err("PPK key field offset overflow"))?;
        let length_slice = self
            .bytes
            .get(start..end_len)
            .ok_or_else(|| ppk_err("truncated PPK key field"))?;
        let length_bytes: [u8; 4] = length_slice
            .try_into()
            .map_err(|_| ppk_err("invalid PPK key field header"))?;
        let length = u32::from_be_bytes(length_bytes) as usize;
        self.offset = end_len
            .checked_add(length)
            .ok_or_else(|| ppk_err("PPK key field length overflow"))?;
        self.bytes
            .get(start..self.offset)
            .ok_or_else(|| ppk_err("truncated PPK key field data"))
    }

    fn finish(&self) -> Result<(), OpsError> {
        if self.offset == self.bytes.len() {
            Ok(())
        } else {
            Err(ppk_err("unexpected trailing data in PPK public key"))
        }
    }
}

fn string_value(field: &[u8]) -> Result<&[u8], OpsError> {
    let head = field
        .get(..4)
        .ok_or_else(|| ppk_err("truncated SSH key field"))?;
    let length_bytes: [u8; 4] = head
        .try_into()
        .map_err(|_| ppk_err("invalid SSH key field header"))?;
    let length = u32::from_be_bytes(length_bytes) as usize;
    let value = field
        .get(4..)
        .ok_or_else(|| ppk_err("truncated SSH key field"))?;
    if value.len() != length {
        return Err(ppk_err("invalid SSH key field length"));
    }
    Ok(value)
}

fn normalize_integer(value: &[u8], size: usize) -> Result<Vec<u8>, OpsError> {
    let value = value.strip_prefix(&[0]).unwrap_or(value);
    if value.len() > size {
        return Err(ppk_err("PPK private exponent is too large"));
    }
    let mut out = vec![0_u8; size];
    out[size - value.len()..].copy_from_slice(value);
    Ok(out)
}

fn push_string(out: &mut Vec<u8>, value: &[u8]) -> Result<(), OpsError> {
    let len = u32::try_from(value.len()).map_err(|_| ppk_err("SSH key field is too large"))?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(value);
    Ok(())
}

fn decode_hex(value: &str) -> Result<Vec<u8>, &'static str> {
    if !value.len().is_multiple_of(2) {
        return Err("hex value has odd length");
    }
    value
        .as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let text = std::str::from_utf8(pair).map_err(|_| "invalid hex digit")?;
            u8::from_str_radix(text, 16).map_err(|_| "invalid hex digit")
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod test_vectors {
    pub const PPK_V2_RSA: &str = "\
PuTTY-User-Key-File-2: ssh-rsa
Encryption: none
Comment: imported-openssh-key
Public-Lines: 6
AAAAB3NzaC1yc2EAAAADAQABAAABAQCLPxtazUgsCUb2PJuqHIrl2jMp3R+YMjpy
w/zgFfMP1Jg+7YhtV44vtOWH8i2v3SAfg5h7DShWLq62hH1i5raOMdrmS/hdrVFR
EA4A5Jk8VKGlCaTFjGl52J4kNj0XzWeBZ33JM+uHWswCLUrTpwwlF8jhoPv33/Ei
tqbH1ThRBk/R4Px4PVUbR8MjArWqd3vwoojGXT79MnvgxR5EtbIeo+lyWWIBoMdn
0gWCwNoJHGV1JGgtHWE6qq+o2ub2Va8Ntrg1s+lpG1l5mp2t5iJ3ADZossJDQDfV
FGPx5NKAVjCxwbyjg20JyceMGUsiA/wYpiiS/kFreVQjaRpJdnZh
Private-Lines: 14
AAABAEncaJsqpqzNIvn8Pinmx/qSWm9LXrXxdrVnplwK6IouH6/JeYNeXQqLLvGE
kZ1mcuKkgB5NZWcJjh08e/IZJR6Z7V4ZUB4IkEiqdnMczveEgNW1HtS23UAHmiLl
LlTQ3KV0ivFN/BIpJGvHMJjCVBvc2O5t4RmjjRn3vtHjFONM6CldbyJsSovXEFvF
CrPP9b90qHI0Me+H2VSUPq/sngQuCBRJ48X/ch51mY4eYf0sASm77nU5yLq6QIp5
CbaVLezJ+B1OMZ6CWJGqc8Zgw1c6K20PWvJ+5tUwJ4mTIcTEg8ULXciqS5ewxa/j
ySY/TeY8NXWnyfZxHx/uQqdJoxEAAACBAMgQ2GaGkY+YZjwuJtW+9rjxnGMcj5tv
d/8Y4FJ+fNhQl2TMES+10gJZcWLU0gVWTzIUptAOegR+g2qW/jlz5TH7/AjFoNWG
3guPIPQHn8lJpS3OU9Rv3GRX+ElIhPbAXucg7Fswt7QAqUn+QbWUdUbP/49QL9BW
BtZG8PnfeE+1AAAAgQCyLUoffD8Xc4HqvA5liyVCC/1CYm68bKSWY+RFa+YE7kvR
iUoh/iLpZD7dBTLWhy0nMtMmRq6/X7+Hbh+K+1hHYoPHZhJdKMQmFUhsOBD5nNZ1
lzw8hwwBlm9o0cEojSTUp94Z4EGGdXGLfVIjW1hnX9yd8hBj+VDIINexu/I/fQAA
AIAU5SFWYzgbTaLY9vH/KPGAi9J0VShBZwPGsV17fq8hT5YQFOqZpK7141HQaig7
NRZ1knw7iBjUzoNupFvz22Sz6hevvweAWnGWesxezUAmFAO4VmHtzKAzop++phAi
4aQI5N7N3O0mXzo7ZioJRVzvXLVnx/QT4ofedLYRNsSMyQ==
Private-MAC: 11e0e7a752c7e6b1b526cb9a59abf9dea51c2b7f";

    pub const PPK_V2_RSA_ENCRYPTED: &str = "\
PuTTY-User-Key-File-2: ssh-rsa
Encryption: aes256-cbc
Comment: meatshell-rsa-v2
Public-Lines: 6
AAAAB3NzaC1yc2EAAAADAQABAAABAQCY90zUUkn1efBmnT3ZeXLJukTo2+8dIK7j
7mQhYlIEEaySb7KIsw6dwqT21Z/dL/RcFEJthMy3M5X/7IKFxhtMN4pN/qjm/QU2
Q5wBATb83S/3mm9uyMjNUoCZ5TeymqCY8EYsa5dCmN0+VcKbey+C/n6G6AUoBwT8
DMAARtmzNy4EZj6vcwHidu4P9eJlO0qPTwPFIAIHh1okJ+LkG2z0Epe8E76Ecqgq
H9BiOv8R95qaMyLeQnFIW8o6vcsvkVsu5WV6VKDoRUVZ7fkEAiI//U6O8FsdL7kD
d1fukNHTq3ywyxPmKS6ZxBFMq/B+/FK4VxEho0UsFLPsvwFhOJlp
Private-Lines: 14
LgikhXjftnStzV2SsMv5i0SKuBYu/MKtUnHSEesXMwotIJMOk0LEsS9c6PmuTVft
Zvh/yHSAzSZsnKH7cDbindtXWeJdaVYhWf2tg4w6c77MHsPB8HCtyLiCdOgaLCm7
TWhyS1PYJpUNkNnLo6HQRG1h1t8UK/ECzvNjnxoIv1YbctJnla8kB59QYngVp/8K
vS9z7ksvDk0fByKvhlSOwCgTeBrGFFtnpmzFuyW4C7oxSTAD61NQ/ukEv8UuqZZv
4b8iTaqxQ91ugMlHiA03V4Dy4J9zPmCrWa+qPdPcYXngpUPuLY6ZESTDwzeSAfjJ
D87NAmCwJsYpSvDbxy4V2uR4lSBv6fql+T7Lt6U2q3OxHCGo5rxGgwAwFrwVXiXg
KZct/XxwOYQAKL+8Ufkt5KmFn+yNBqEbAVBqyIaNERnM2hZsQ9ZdjI4I0MmLTql6
AHtO8Pb7Co4GrUFo5ZmC2KewdtX15MiSb2OJzZeQPoMinZncr0z+KGke2i24R+9y
oF2FKpsjsNt80KquoCMRCTkWe6MaD24WxynZczsTM19tK7TV4HREEwsu0pxyjpa9
TaSkdO9JbYXRSFkMP2SgEyAzmvzXkp119qRmRf3z1d7fnSsyplP/zQDcIYrSMupN
A6vf5siL+Zx8J8iFqd68eB2f5AlJjVL4+5QJEkqc/z8mF3FsKDsQUzJgvgNbSUdM
H787/Jch1A4gO3cT2CJmmPjV968t5vumLGjkyfsqruebAZEO/g0Q+LgUHggrh07M
2RO3Rb/qzLmz5WwzBaqTBzfLaJLVTa6J3rzzNm88rqEo1A4RzoYQSyFZEeZ2A2Ox
e5g+ggAcoMTcUYxZtQein/vs8OeByBMSUt/y8taOaEtMOjw0DgCt1qVjeysjr+pg
Private-MAC: 489382fd0127135dc2c9bdafda9eb1eb09c93b4d";

    pub const PPK_V3_ED25519: &str = "\
PuTTY-User-Key-File-3: ssh-ed25519
Encryption: none
Comment: meatshell-ed25519
Public-Lines: 2
AAAAC3NzaC1lZDI1NTE5AAAAIDjHi0F8+tN/EgBtAGD5lxv1tP+afSW21dx9+n60
gf7Y
Private-Lines: 1
AAAAIIZwCfrUXucryaSrbDDxWRHb9ODkaR7kiizy2n4o2Y4Z
Private-MAC: c69b4bf8580b7409ec87568b5a9302934d429ba6fe471d5d6dcbb39d0353237a";

    pub const PPK_V3_ECDSA_ENCRYPTED: &str = "\
PuTTY-User-Key-File-3: ecdsa-sha2-nistp256
Encryption: aes256-cbc
Comment: meatshell-ecdsa
Public-Lines: 3
AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBIo9UqVKPunH
kM4LqblhQDQKu3LJYeiUd/BEM43WxfVulnhBmZbYf20ZynYt9+bZoB3aXQcP69UF
VXa+VZap5y4=
Key-Derivation: Argon2id
Argon2-Memory: 8192
Argon2-Passes: 21
Argon2-Parallelism: 1
Argon2-Salt: f376323682e15247081e84e7d127bcad
Private-Lines: 1
0t5koXBp3ufEHjDI21cHVQSsPBj2pyXW2L+C2scqhQbzcVLyfTBuXsmyUhIsWE3X
Private-MAC: e609788ac8445bc9957aaecf189d728c85c0420556d6c22aa986d546643c0280";
}

#[cfg(test)]
mod tests {
    use super::test_vectors::*;
    use super::*;

    #[test]
    fn detects_ppk_content() {
        assert!(is_ppk(PPK_V2_RSA.as_bytes()));
        assert!(!is_ppk(b"-----BEGIN OPENSSH PRIVATE KEY-----"));
    }

    #[test]
    fn loads_unencrypted_ppkv2_rsa() {
        let key = decode_ppk(PPK_V2_RSA.as_bytes(), "").expect("decode ppkv2 rsa");
        assert!(key.algorithm().is_rsa());
    }

    #[test]
    fn loads_encrypted_ppkv2_rsa() {
        let key = decode_ppk(PPK_V2_RSA_ENCRYPTED.as_bytes(), "v2-passphrase")
            .expect("decode encrypted ppkv2 rsa");
        assert!(key.algorithm().is_rsa());
    }

    #[test]
    fn loads_unencrypted_ppkv3_ed25519() {
        let key = decode_ppk(PPK_V3_ED25519.as_bytes(), "").expect("decode ppkv3 ed25519");
        assert_eq!(key.algorithm().as_str(), "ssh-ed25519");
    }

    #[test]
    fn loads_encrypted_ppkv3_ecdsa() {
        let key = decode_ppk(PPK_V3_ECDSA_ENCRYPTED.as_bytes(), "test-passphrase")
            .expect("decode encrypted ppkv3 ecdsa");
        assert_eq!(key.algorithm().as_str(), "ecdsa-sha2-nistp256");
    }

    #[test]
    fn rejects_incorrect_ppkv3_passphrase() {
        let error = decode_ppk(PPK_V3_ECDSA_ENCRYPTED.as_bytes(), "wrong")
            .unwrap_err()
            .to_string();
        assert!(error.contains("incorrect") || error.contains("damaged"));
    }

    #[test]
    fn rejects_modified_ppk_before_key_conversion() {
        let changed = PPK_V2_RSA.replace("imported-openssh-key", "modified-comment");
        let error = decode_ppk(changed.as_bytes(), "").unwrap_err().to_string();
        assert!(error.contains("damaged"));
    }

    #[test]
    fn rejects_unsupported_version() {
        let changed = PPK_V2_RSA.replacen("File-2", "File-4", 1);
        assert!(decode_ppk(changed.as_bytes(), "")
            .unwrap_err()
            .to_string()
            .contains("version 4"));
    }
}
