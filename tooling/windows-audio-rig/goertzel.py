# goertzel.py <freq> <file.raw>: per second, the level of that pitch in 48 kHz mono s16le audio, 0..1 of full scale.
import array, math, sys
freq, path = float(sys.argv[1]), sys.argv[2]
a = array.array("h"); a.frombytes(open(path, "rb").read())
n = 48000
out = []
for s in range(0, len(a) - n + 1, n):
    c = 2 * math.cos(2 * math.pi * freq / 48000); q1 = q2 = 0.0
    for x in a[s:s + n]:
        q0 = x / 32768 + c * q1 - q2; q2 = q1; q1 = q0
    out.append(math.sqrt(q1 * q1 + q2 * q2 - c * q1 * q2) * 2 / n)
print(" ".join(f"{v:.3f}" for v in out))
