import argparse
import json
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from PIL import Image, ImageOps


ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from workbench_config import DATA_DIR, asset_path, comfy_assets, write_comfy_paths

COMFY = asset_path("runtime", "comfyui")
ENDPOINT = "http://127.0.0.1:8192"


def request(path, data=None):
    body = json.dumps(data).encode() if data is not None else None
    headers = {"Content-Type": "application/json"} if body else {}
    with urllib.request.urlopen(urllib.request.Request(ENDPOINT + path, body, headers), timeout=3) as response:
        return json.load(response)


def workflow(filenames, prompt, width, height, seed):
    assets = comfy_assets("flux")
    nodes = {}

    def add(class_type, **inputs):
        key = str(len(nodes) + 1)
        nodes[key] = {"class_type": class_type, "inputs": inputs}
        return [key, 0]

    model = add("UnetLoaderGGUF", unet_name=assets["diffusion_models"].name)
    clip = add("CLIPLoaderGGUF", clip_name=assets["text_encoders"].name, type="flux2")
    vae = add("VAELoader", vae_name=assets["vae"].name)
    condition = add("CLIPTextEncode", text=prompt, clip=clip)
    for filename in filenames:
        reference = add("VAEEncode", pixels=add("LoadImage", image=filename), vae=vae)
        condition = add("ReferenceLatent", conditioning=condition, latent=reference)
    guider = add("BasicGuider", model=model, conditioning=condition)
    sampler = add("KSamplerSelect", sampler_name="euler")
    sigmas = add("Flux2Scheduler", steps=4, width=width, height=height)
    latent = add("EmptyFlux2LatentImage", width=width, height=height, batch_size=1)
    result = add("SamplerCustomAdvanced", noise=add("RandomNoise", noise_seed=seed),
                 guider=guider, sampler=sampler, sigmas=sigmas, latent_image=latent)
    add("SaveImage", filename_prefix="flux-edit", images=add("VAEDecode", samples=result, vae=vae))
    return nodes


def gpu_memory_mib():
    try:
        reply = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                                        text=True, timeout=3, creationflags=subprocess.CREATE_NO_WINDOW)
        return int(reply.splitlines()[0])
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return 0


def prepare_reference(source_path, destination, max_size):
    with Image.open(source_path) as source:
        ref = ImageOps.exif_transpose(source).convert("RGB")
        ref.thumbnail((max_size, max_size))
        size = tuple(max(16, round(n / 16) * 16) for n in ref.size)
        ref.resize(size, Image.Resampling.LANCZOS).save(destination)
    return size


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("image", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("prompt")
    parser.add_argument("--size", type=int, default=768)
    parser.add_argument("--seed", type=int, default=42917)
    parser.add_argument("--reference", type=Path, action="append", default=[])
    args = parser.parse_args()
    if len(args.reference) > 2:
        parser.error("At most two auxiliary references are supported")

    run = DATA_DIR / ".work" / "flux-run"
    run.mkdir(parents=True, exist_ok=True)
    filenames = ["reference.png"]
    size = prepare_reference(args.image, run / filenames[0], args.size)
    for index, source in enumerate(args.reference, start=2):
        filename = f"reference-{index}.png"
        prepare_reference(source, run / filename, min(args.size, 512))
        filenames.append(filename)

    model_paths = run / "model-paths.yaml"
    write_comfy_paths(model_paths, "flux")
    cmd = [sys.executable, str(COMFY / "main.py"),
           "--listen", "127.0.0.1", "--port", "8192", "--lowvram", "--cpu-vae",
           "--extra-model-paths-config", str(model_paths),
           "--input-directory", str(run), "--output-directory", str(run), "--user-directory", str(run)]
    baseline = gpu_memory_mib()
    peak = baseline
    log_path = run / "comfy.log"
    with log_path.open("w", encoding="utf-8") as log:
        server = subprocess.Popen(cmd, cwd=COMFY, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(120):
                if server.poll() is not None:
                    raise RuntimeError(f"ComfyUI exited. See {log_path}")
                try:
                    request("/system_stats")
                    break
                except OSError:
                    time.sleep(1)
            else:
                raise TimeoutError(f"ComfyUI did not start. See {log_path}")

            started = time.monotonic()
            try:
                reply = request("/prompt", {"prompt": workflow(filenames, args.prompt, *size, args.seed)})
            except urllib.error.HTTPError as error:
                raise RuntimeError(error.read().decode()) from error
            prompt_id = reply["prompt_id"]
            while time.monotonic() - started < 600:
                peak = max(peak, gpu_memory_mib())
                result = request(f"/history/{prompt_id}").get(prompt_id)
                if result:
                    if result["status"]["status_str"] != "success":
                        raise RuntimeError(json.dumps(result["status"], ensure_ascii=False))
                    filename = next(image["filename"] for node in result["outputs"].values() for image in node.get("images", []))
                    args.output.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(run / filename, args.output)
                    with Image.open(args.output) as generated:
                        generated.verify()
                    print(f"{size[0]}x{size[1]} | {time.monotonic() - started:.1f}s | GPU baseline {baseline} MiB | GPU peak {peak} MiB")
                    return
                time.sleep(0.5)
            raise TimeoutError(f"Generation did not finish. See {log_path}")
        finally:
            server.terminate()
            server.wait(timeout=15)


if __name__ == "__main__":
    main()
