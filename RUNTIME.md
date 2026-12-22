# Windows 运行环境与模型目录

仓库可以放在任意盘符。以下命令在克隆后的仓库根目录执行。工作台的默认模型目录是项目下的 `models/`，默认工具目录是项目下的 `tools/`。

## 1. 启动设置页

安装 Windows x64 的 Python 3.12。创建工作台环境并安装页面所需的 Pillow。安装程序见 [Python Windows 下载](https://www.python.org/downloads/windows/)。

```powershell
py -3.12 -m venv .\venvs\flux-gpu
$workbenchPython = (Resolve-Path .\venvs\flux-gpu\Scripts\python.exe).Path
& $workbenchPython -m pip install --upgrade pip
& $workbenchPython -m pip install Pillow
& $workbenchPython -B .\app.py --open
```

浏览器会打开 `http://127.0.0.1:8765`。可以先在「设置」下载需要的模型，再安装对应的推理环境。安装或修改路径后，双击 `Shutdown-Workbench.cmd` 关闭旧进程，再用 `Start-FLUX.cmd` 启动。已有 Python 环境也可以直接调用它的 `python.exe` 运行 `app.py --open`。

## 2. 按功能安装推理环境

| 功能 | 依赖 | 默认位置 |
|---|---|---|
| FLUX、Krea 2、Z-Image 改图或出图 | ComfyUI、ComfyUI-GGUF、PyTorch | `tools/ComfyUI-master/` |
| Stable Audio 3 配乐 | ComfyUI、PyTorch | `tools/ComfyUI-master/` |
| Qwen3 图文分镜 | llama.cpp Windows x64 的 `llama-server.exe` 和同包 DLL | `tools/llama-story/` |
| Fish Audio 旁白 | s2.cpp Windows x64 的 `s2.dll`、配套 DLL、工作台环境里的 NumPy 和 SciPy | `tools/s2cpp-windows/` |
| Kokoro 日语旁白 | 独立 Python 环境、CPU PyTorch、Kokoro、Misaki 日语依赖、SoundFile | `venvs/hf-env/` |
| 上传配乐、导出整部旁白 | 工作台 Python 环境里的 PyAV | `venvs/flux-gpu/` |

### 图片和配乐

本机使用 ComfyUI `v0.49.0`。先按显卡和驱动选择 PyTorch 安装命令，在 `$workbenchPython` 对应的环境执行。然后安装 ComfyUI 的依赖。需要使用图片模型时，再安装 GGUF 节点依赖。 [PyTorch 安装选择器](https://pytorch.org/get-started/locally/) · [ComfyUI 手动安装](https://docs.comfy.org/installation/manual_install) · [ComfyUI-GGUF](https://github.com/city96/ComfyUI-GGUF)

```powershell
New-Item -ItemType Directory -Force .\tools | Out-Null
git clone --branch v0.49.0 --depth 1 https://github.com/Comfy-Org/ComfyUI.git .\tools\ComfyUI-master
& $workbenchPython -m pip install -r .\tools\ComfyUI-master\requirements.txt
git clone https://github.com/city96/ComfyUI-GGUF.git .\tools\ComfyUI-master\custom_nodes\ComfyUI-GGUF-main
& $workbenchPython -m pip install -r .\tools\ComfyUI-master\custom_nodes\ComfyUI-GGUF-main\requirements.txt
& $workbenchPython -c "import torch; print(torch.__version__, torch.cuda.is_available())"
```

工作台会在生成时启动所需的 ComfyUI 进程。使用 Krea 2 → Z-Image 时，在设置页下载 Krea 2 和 Z-Image 两组模型。Stable Audio 3 的权重和文本编码器也在同一个下载选项内。 [Stable Audio 3 工作流文档](https://docs.comfy.org/tutorials/audio/stable-audio/stable-audio-3)

#### Krea 2 的 ComfyUI-GGUF 兼容适配

运行 Krea 2 或 Krea 2 → Z-Image 时，TikOn 会把已安装的 ComfyUI-GGUF 复制到该任务的临时目录。如果副本中 `loader.py` 的 `IMG_ARCH_LIST` 还没有 `krea2`，TikOn 会在副本中补上这一项，再用该副本启动 ComfyUI。任务退出时，TikOn 会清理临时目录。

换电脑时，按上面的步骤安装 ComfyUI 和 ComfyUI-GGUF，再下载模型即可。适配逻辑在 [comfy_image.py](comfy_image.py) 中自动执行，共享 `tools/` 里的原始插件文件保持原样。若上游新版改变了加载器结构，需检查兼容性，优先使用与本项目工作流匹配的版本。

图片页的宽高、提示词和种子由 TikOn 后端写入工作流。在串行模式中，Krea 2 按指定尺寸生成底图，Z-Image 以该底图的尺寸重绘，并接收单独设置的重绘强度。

### Qwen3 文案

下载 Windows x64 的 llama.cpp 包并解压到 `tools/llama-story/`。本机实测的是 `b10941` CPU 包。该目录应直接包含 `llama-server.exe` 和配套 DLL。 [llama.cpp b10941 发布页](https://github.com/ggml-org/llama.cpp/releases/tag/b10941)

```powershell
.\tools\llama-story\llama-server.exe --version
```

### Fish Audio 和 Kokoro

Fish Audio 需要能被工作台加载的 s2.cpp Windows x64 共享库。把同一构建的 `s2.dll` 和依赖 DLL 放在 `tools/s2cpp-windows/`。自行构建时，在安装好 Visual Studio C++ 工具和 CMake 后，按照上游说明开启 `S2_BUILD_SHARED_LIBRARIES`。使用 Vulkan 时再开启 `S2_VULKAN` 并准备其 SDK。工作台的接口以 `work/run-fish-s2.py` 为准，安装后可在「音频」用一句短台词验证。 [s2.cpp 构建与接口说明](https://github.com/rodrigomatta/s2.cpp#building)

```powershell
& $workbenchPython -m pip install numpy scipy av
py -3.12 -m venv .\venvs\hf-env
$kokoroPython = (Resolve-Path .\venvs\hf-env\Scripts\python.exe).Path
& $kokoroPython -m pip install torch --index-url https://download.pytorch.org/whl/cpu
& $kokoroPython -m pip install "kokoro==0.9.4" "misaki[ja]==0.9.4" numpy soundfile
```

Kokoro 在本项目使用日语流程。日语分词依赖由 `misaki[ja]` 安装。模型和默认日语音色从设置页一起下载。 [Kokoro 日语管道](https://github.com/hexgrad/kokoro/blob/main/kokoro/pipeline.py)

## 3. 下载模型并验证

打开「设置 → 模型设置」，点需要的模型旁边的「下载模型」。工作台会下载固定版本的权重和配套文件，并校验 SHA-256。下载中断后可以重试。

「模型文件齐全」表示相应文件已找到。「缺少运行环境文件」会列出要补齐的运行程序。文件准备好后，用一张小图、一句短台词或一段短配乐分别试跑自己会用的流程。

## 4. 自定义本机路径

在仓库根目录新建 `workbench.local.json`。相对路径以仓库根目录为准，绝对路径推荐使用正斜杠。下面的例子把默认模型统一存到 `D:/AI/models`，并指定已有的推理环境。只留需要改的项即可。

```json
{
  "paths": {
    "model_dir": "D:/AI/models"
  },
  "runtime": {
    "comfyui": "D:/AI/ComfyUI",
    "llama_server": "D:/AI/llama/llama-server.exe",
    "fish_library": "D:/AI/s2/s2.dll",
    "kokoro_python": "D:/AI/venvs/kokoro/Scripts/python.exe"
  }
}
```

- `paths.model_dir` 同时用于下载和推理。多个项目可通过绝对路径或 `../models` 使用同一套模型文件。可以先把已有模型按原目录结构复制到新位置，再重启工作台。
- 单个模型文件可以用 `workbench.defaults.json` 中对应的组和字段覆盖。例如用 `flux.vae` 指向自己已有的 VAE。单独覆盖的文件由使用者准备，设置页会显示实际所用路径。
- Krea 2 和 Z-Image 会优先查找设置的模型目录，缺少文件时也会检查所配置的 ComfyUI 下的 `models/`。
- ComfyUI 的 Python 环境取决于你用哪个 `python.exe` 启动工作台。可以直接执行 `& 'D:/AI/venvs/workbench/Scripts/python.exe' -B .\app.py --open`。
- `workbench.local.json`、`models/`、推理程序和作品数据都由 Git 忽略。新机器在仓库外保存作品时，可以在启动前设置 `WORKBENCH_DATA_DIR`。
