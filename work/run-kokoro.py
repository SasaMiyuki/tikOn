import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from kokoro import KModel, KPipeline


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from workbench_config import asset_path

SAMPLE_RATE = 24_000


def main():
    directory = Path(sys.argv[1])
    config = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
    torch.set_num_threads(min(torch.get_num_threads(), 4))
    model = KModel(repo_id='hexgrad/Kokoro-82M', config=str(asset_path('kokoro', 'config')),
                   model=str(asset_path('kokoro', 'weights'))).eval()
    pipeline = KPipeline(lang_code='j', repo_id='hexgrad/Kokoro-82M', model=model, device='cpu')
    voice = torch.load(asset_path('kokoro', 'voice'), weights_only=True)
    chunks = []
    for line in config['text'].splitlines():
        if line.strip():
            line_chunks = [part.audio.cpu().numpy() for part in pipeline(line, voice=voice, speed=config['speed'])]
            if line_chunks:
                if chunks:
                    chunks.append(np.zeros(SAMPLE_RATE // 5, dtype=np.float32))
                chunks.extend(line_chunks)
    if not chunks:
        raise RuntimeError('The text produced no audio.')
    waveform = np.concatenate(chunks)
    if not np.isfinite(waveform).all() or np.max(np.abs(waveform)) < 0.001:
        raise RuntimeError('The model produced invalid audio.')
    sf.write(directory / 'result.wav', waveform, SAMPLE_RATE, subtype='PCM_16')
    print(json.dumps({'duration_seconds': round(len(waveform) / SAMPLE_RATE, 2),
                      'sample_rate': SAMPLE_RATE, 'channels': 1, 'format': 'WAV · PCM 16 位'}, ensure_ascii=False))


if __name__ == '__main__':
    main()
