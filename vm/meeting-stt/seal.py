"""Zip a folder and encrypt it to vm/meeting-stt/key.pem (RSA-OAEP-SHA256 + AES-256-GCM)."""
import base64, io, json, os, sys, zipfile
from pathlib import Path
from cryptography.hazmat.primitives import serialization, hashes
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

src, dst = Path(sys.argv[1]), Path(sys.argv[2])
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
    if src.exists():
        for f in src.rglob('*'):
            if f.is_file():
                z.write(f, f.relative_to(src).as_posix())
pub = serialization.load_pem_public_key((Path(__file__).parent / 'key.pem').read_bytes())
k, n = AESGCM.generate_key(bit_length=256), os.urandom(12)
b = lambda x: base64.b64encode(x).decode()
ek = pub.encrypt(k, padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))
dst.write_text(json.dumps({'k': b(ek), 'n': b(n), 'c': b(AESGCM(k).encrypt(n, buf.getvalue(), None))}))
print('sealed', dst.stat().st_size, 'bytes')
