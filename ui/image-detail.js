let dialog;

function openDetail(title, url, rows, showDimensions = false) {
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'batch-detail';
    dialog.setAttribute('aria-labelledby', 'batch-detail-title');
    dialog.innerHTML = '<div class="dialog-head"><h2 id="batch-detail-title"></h2><button class="secondary" type="button">关闭</button></div><img id="batch-detail-image" alt="生成图片"><dl id="batch-detail-info"></dl>';
    const close = dialog.querySelector('button');
    close.id = 'batch-detail-close';
    close.addEventListener('click', () => dialog.close());
    document.body.append(dialog);
  }

  dialog.querySelector('h2').textContent = title;
  const image = dialog.querySelector('img');
  image.alt = title;
  const info = dialog.querySelector('dl');
  info.replaceChildren(...rows.flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value ?? '—';
    return [term, description];
  }));
  image.onload = null;
  image.onerror = null;
  if (showDimensions) {
    const term = document.createElement('dt');
    const dimensions = document.createElement('dd');
    term.textContent = '分辨率';
    dimensions.textContent = '正在读取…';
    info.append(term, dimensions);
    image.onload = () => { dimensions.textContent = `${image.naturalWidth} × ${image.naturalHeight}`; };
    image.onerror = () => { dimensions.textContent = '无法读取图片'; };
  }
  image.src = url;
  if (showDimensions && image.complete && image.naturalWidth) image.onload();
  dialog.showModal();
}

export function showImageDetail(item, url) {
  const rows = [['提示词', item.prompt], ['种子', item.seed], ['分辨率', item.dimensions],
    ['模型', item.model_label ?? 'FLUX.2 Klein 4B · GGUF Q4'], ['参考图', `${item.reference_count ?? 1} 张`]];
  if (item.strength !== undefined) rows.push(['重绘强度', item.strength]);
  if (item.duration_seconds !== undefined) rows.push(['生成耗时', `${item.duration_seconds} 秒`]);
  const metrics = item.metrics?.match(/\| ([\d.]+)s \| GPU baseline (\d+) MiB \| GPU peak (\d+) MiB/);
  if (metrics) rows.push(['生成耗时', `${metrics[1]} 秒`], ['整卡显存峰值', `${metrics[3]} MiB`]);
  if (item.model_prompt) rows.push(['实际送入模型', item.model_prompt]);
  openDetail(item.title || '生成详情', url, rows);
}

export function showReferenceDetail(title, url, file) {
  const rows = [['用途', title]];
  if (file) {
    rows.push(['文件名', file.name], ['文件大小', `${(file.size / 1024).toLocaleString('zh-CN', {maximumFractionDigits: 1})} KiB`]);
  } else {
    rows.push(['图片来源', '这次生成时保存的参考图副本']);
  }
  openDetail(title, url, rows, true);
}
