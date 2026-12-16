# Make small raw test copies of TLC plate photos for scripts/tlc-lane-eval.ts.
# Usage: python scripts/tlc-lane-eval-prepare.py "<TLC folder>" "<output folder>"
# For every plate folder that has microadjusted_lane_config.csv it writes, per photo version
# (uni = uni_linint_corrected PNG, linint = linint_corrected PNG, jpg = raw camera JPG, middle exposure)
# and channel, <plate>__<version>__<channel>.rgb.gz: a 256-byte JSON header, then RGB bytes at 1300 px wide.
import sys, os, re, gzip, json
from multiprocessing import Pool
from PIL import Image
ROOT = sys.argv[1]
OUT = sys.argv[2]
W = 1300

def pick(files, variant, ch):
    if variant == 'uni':
        c = [f for f in files if f.startswith('uni_linint_corrected_') and f.endswith(f'_{ch}.png')]
    elif variant == 'linint':
        c = [f for f in files if f.startswith('linint_corrected_') and f.endswith(f'_{ch}.png')]
    else:
        c = [f for f in files if re.match(r'^\d{4}-\d\d-\d\d_[\d-]+_(\d+)_' + ch + r'\.jpg$', f)]
        c.sort(key=lambda f: int(re.match(r'^\d{4}-\d\d-\d\d_[\d-]+_(\d+)_', f).group(1)))
        if c: c = [c[(len(c) - 1) // 2]]
    return c[0] if c else None

def job(args):
    folder, variant, ch = args
    files = os.listdir(os.path.join(ROOT, folder))
    f = pick(files, variant, ch)
    if not f: return None
    safe = re.sub(r'[^A-Za-z0-9_.-]', '_', folder)
    dst = os.path.join(OUT, f'{safe}__{variant}__{ch}.rgb.gz')
    if not os.path.exists(dst):
        im = Image.open(os.path.join(ROOT, folder, f)).convert('RGB')
        w = min(W, im.width); h = max(1, round(im.height * w / im.width))
        sw, sh = im.width, im.height
        im = im.resize((w, h), Image.BOX)
        with gzip.open(dst, 'wb', compresslevel=1) as g:
            g.write(json.dumps({'w': w, 'h': h, 'srcW': sw, 'srcH': sh, 'file': f}).encode().ljust(256))
            g.write(im.tobytes())
    return dst

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    folders = sorted(d for d in os.listdir(ROOT) if os.path.isfile(os.path.join(ROOT, d, 'microadjusted_lane_config.csv')))
    jobs = [(d, v, c) for d in folders for v in ('uni', 'linint', 'jpg') for c in ('UV254', 'UV366', 'White')]
    with Pool(8) as p:
        n = sum(1 for r in p.imap_unordered(job, jobs) if r)
    print('converted', n, 'of', len(jobs))
