# 本地工作台

Windows 上运行的本地图片、音频和图文短片工作台。照片墙用于查看批量出图结果，也支持置顶照片。

## 启动

在仓库根目录执行以下 PowerShell 命令。现有安装可以直接继续使用 `venvs/flux-gpu` 和原来的模型目录。

```powershell
.\venvs\flux-gpu\Scripts\python.exe -B .\ui\app.py --open
```

也可以双击 `ui/Start-FLUX.cmd`。工作台监听 `http://127.0.0.1:8765`。修改配置后，先关闭工作台再启动。

### 在新机器上准备运行环境

- 工作台页面和照片墙需要 Python 和 Pillow。可以使用任意装好 Pillow 的 Python 执行 `python -B .\ui\app.py --open`。
- 图片和短片配乐需要独立安装与所选模型兼容的 ComfyUI。默认目录是 `tools/ComfyUI-master`。在启动工作台的同一个 Python 环境里安装 ComfyUI 的依赖及适合本机的 PyTorch，图片流程还需要把 ComfyUI-GGUF 安装到 `custom_nodes/ComfyUI-GGUF-main` 并安装它的依赖。Krea 2 流程需要支持 Krea 2 的 ComfyUI。
- Kokoro 默认使用 `venvs/hf-env/Scripts/python.exe`。这个环境需要 PyTorch、NumPy、SoundFile、Kokoro 和 Kokoro 的日语分词依赖。Fish Audio 使用兼容的 `s2.dll` 及其依赖，且在启动工作台的环境中使用 NumPy 和 SciPy 处理输出。
- 短片分镜需要支持 JSON Schema 结构化输出的 `llama-server.exe`。旁白使用 Fish Audio，分镜图片使用 FLUX。
- 按使用的功能自行准备权重及所需的编码器、VAE、分词器或音色文件。打开 `/api/image-models` 可以检查各图片流程缺少的文件。文件齐全后，推理环境和模型兼容性需要通过实际生成一张图片或一段音频确认。

## 更换模型文件

`workbench.defaults.json` 记录默认位置。新建 `workbench.local.json`，只填要替换的字段。相对路径以仓库根目录为准，也可以用带盘符的绝对路径。Windows 路径在 JSON 里推荐写成 `D:/models/...`。

```json
{
  "flux": {
    "label": "FLUX.2 Klein 4B · 我的量化版本",
    "diffusion_models": "D:/models/flux/compatible-klein-4b.gguf"
  },
  "story_text": {
    "weights": "D:/models/story/compatible-instruct.gguf"
  }
}
```

- `flux`、`krea2`、`zimage` 分别支持指定图片权重、文本编码器、VAE 和显示名称。组合流程使用 Krea 2 和 Z-Image 的两组配置。同一组合流程里，如果同类文件来自不同目录并且内容不同，请给它们取不同的文件名。
- `kokoro`、`fish`、`story_text` 和 `story_music` 分别配置语音、分镜模型和配乐文件。`runtime` 可以指定本机的 ComfyUI 和外部推理程序。
- 替换文件要符合当前流程的节点、模型架构和文件格式要求。比如 FLUX 流程当前使用 FLUX.2 的采样节点和 GGUF 加载器。接入 SDXL 或另一个后端，需要新增或修改工作流和加载方式。

## 用户数据目录

全新安装默认将图片、音频、图文短片、提示词和照片墙状态存到项目根目录的 `user-data/`。也可以在启动前指定仓库外的目录，例如在 PowerShell 中执行：

```powershell
$env:WORKBENCH_DATA_DIR = 'D:/WorkbenchData'
.\venvs\flux-gpu\Scripts\python.exe -B .\ui\app.py --open
```

检测到旧版数据时，工作台默认继续使用 `ui/` 下的原有数据。如果要切换到单独目录，先关闭工作台，再将以下已有目录和文件复制到目标目录，保留原文件名。启动后确认照片和记录都可以打开，再决定如何处理旧副本。

- `renders/`、`batches/`、`audio-renders/`、`stories/`
- `batch-prompts.json`、`prompt-groups.json`、`hidden-prompt-history.json`、`gallery-pins.json`

## Git 仓库包含什么

根目录的 `.gitignore` 只放行源码、启动脚本、说明和默认配置。模型目录、第三方运行时、Python 环境、本地配置、缓存、任务日志、作品、提示词记录、分组和照片墙置顶记录都保留在本机。新增源码文件时，将对应路径加入白名单。

第一次提交前，用 `git status --short` 和 `git diff --cached --name-only` 检查文件清单。另存一份本地作品和设置可以跨机器恢复这些数据。
