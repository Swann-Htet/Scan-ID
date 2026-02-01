const video = document.getElementById('cameraFeed');
const scanStatus = document.getElementById('scanStatus');
const progressBar = document.getElementById('progressBar');
const studentNameEl = document.getElementById('studentName');
const studentIdEl = document.getElementById('studentId');
const previewImage = document.getElementById('capturedImage');
const previewPlaceholder = document.getElementById('previewPlaceholder');
const forceScanBtn = document.getElementById('forceScan');
const cardFrame = document.querySelector('.card-frame');

const workingCanvas = document.createElement('canvas');
const workingCtx = workingCanvas.getContext('2d');
const roiCanvas = document.createElement('canvas');
const roiCtx = roiCanvas.getContext('2d');

let animationHandle;
let isProcessing = false;
let lastCaptureTs = 0;
const CAPTURE_COOLDOWN = 6000;

const roiPixels = { x: 0, y: 0, w: 0, h: 0 };
let baselineTexture;

const hasCameraAccess = !!navigator.mediaDevices?.getUserMedia;

if (!hasCameraAccess) {
  updateStatus('Camera not supported in this browser', 'error');
}

init();

function init() {
  if (!hasCameraAccess) {
    return;
  }

  forceScanBtn.addEventListener('click', () => captureAndProcess());
  window.addEventListener('resize', debounce(recalculateRoi, 150));

  navigator.mediaDevices
    .getUserMedia({ video: { facingMode: 'environment' }, audio: false })
    .then((stream) => {
      video.srcObject = stream;
      return video.play();
    })
    .then(() => {
      updateStatus('Hold your ID steady inside the frame');
      video.addEventListener('loadedmetadata', () => {
        recalculateRoi();
        kickOffMonitor();
      });
    })
    .catch((error) => {
      console.error(error);
      updateStatus('Camera access denied. Please allow camera permissions.', 'error');
    });
}

function kickOffMonitor() {
  cancelAnimationFrame(animationHandle);

  const loop = () => {
    if (video.readyState >= 2 && roiPixels.w && roiPixels.h) {
      analyzeFrame();
    }
    animationHandle = requestAnimationFrame(loop);
  };

  loop();
}

function recalculateRoi() {
  if (!video.videoWidth || !cardFrame) {
    return;
  }

  const contentRect = getDisplayedVideoRect();
  const frameRect = cardFrame.getBoundingClientRect();

  if (!contentRect.width || !frameRect.width) {
    return;
  }

  const scaleX = video.videoWidth / contentRect.width;
  const scaleY = video.videoHeight / contentRect.height;

  const offsetX = frameRect.left - contentRect.left;
  const offsetY = frameRect.top - contentRect.top;

  roiPixels.x = Math.max(0, Math.round(offsetX * scaleX));
  roiPixels.y = Math.max(0, Math.round(offsetY * scaleY));
  roiPixels.w = Math.max(50, Math.round(frameRect.width * scaleX));
  roiPixels.h = Math.max(50, Math.round(frameRect.height * scaleY));
}

function getDisplayedVideoRect() {
  const elementRect = video.getBoundingClientRect();
  if (!elementRect.width || !elementRect.height) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }

  const videoAspect = video.videoWidth / video.videoHeight;
  const elementAspect = elementRect.width / elementRect.height;

  if (!videoAspect || !Number.isFinite(videoAspect)) {
    return elementRect;
  }

  let width;
  let height;
  let left;
  let top;

  if (videoAspect > elementAspect) {
    width = elementRect.width;
    height = width / videoAspect;
    left = elementRect.left;
    top = elementRect.top + (elementRect.height - height) / 2;
  } else {
    height = elementRect.height;
    width = height * videoAspect;
    top = elementRect.top;
    left = elementRect.left + (elementRect.width - width) / 2;
  }

  return { left, top, width, height };
}

function analyzeFrame() {
  workingCanvas.width = video.videoWidth;
  workingCanvas.height = video.videoHeight;
  workingCtx.drawImage(video, 0, 0, workingCanvas.width, workingCanvas.height);

  const { x, y, w, h } = roiPixels;
  if (!w || !h) {
    return;
  }

  const roiData = workingCtx.getImageData(x, y, w, h);
  // Contrast shift inside the ROI signals that a new card entered the frame.
  const metrics = measureTexture(roiData.data);

  // Blend in a moving baseline so we can react to contrast spikes but also catch steady cards.
  baselineTexture = typeof baselineTexture === 'number' ? baselineTexture : metrics.texture;
  const textureDelta = Math.abs(metrics.texture - baselineTexture);
  baselineTexture = baselineTexture * 0.92 + metrics.texture * 0.08;

  const contrastSpike = textureDelta > 14 && metrics.brightness > 18;
  const strongSignal = metrics.texture > 16 && metrics.brightness > 30;
  const now = performance.now();

  if ((contrastSpike || strongSignal) && now - lastCaptureTs > CAPTURE_COOLDOWN && !isProcessing) {
    captureAndProcess(roiData);
  }
}

function captureAndProcess(existingData) {
  if (isProcessing) {
    return;
  }

  const sample = existingData ? persistImageData(existingData) : grabFreshSample();
  if (!sample) {
    updateStatus('Unable to capture frame. Hold steady and try again.', 'error');
    return;
  }

  isProcessing = true;
  lastCaptureTs = performance.now();
  document.body.classList.remove('error');
  document.body.classList.add('scanning');
  updateStatus('Scanning text...', 'active');
  setProgress(8);

  previewPlaceholder.textContent = 'Processing...';
  previewImage.src = sample.dataUrl;
  previewImage.classList.add('visible');

  if (!window.Tesseract) {
    updateStatus('Text engine unavailable. Refresh and try again.', 'error');
    resetScanState();
    return;
  }

  window.Tesseract.recognize(sample.dataUrl, 'eng', {
    logger: ({ progress, status }) => {
      if (status === 'recognizing text') {
        setProgress(Math.round(progress * 100));
      }
    },
  })
    .then(({ data }) => {
      handleOcrResult(data?.text || '');
      updateStatus('Scan complete. Show another card to rescan.', 'success');
    })
    .catch((error) => {
      console.error(error);
      updateStatus('Could not read text. Adjust lighting and retry.', 'error');
    })
    .finally(() => {
      resetScanState();
    });
}

function grabFreshSample() {
  if (!video.videoWidth) {
    return null;
  }

  workingCanvas.width = video.videoWidth;
  workingCanvas.height = video.videoHeight;
  workingCtx.drawImage(video, 0, 0, workingCanvas.width, workingCanvas.height);
  const { x, y, w, h } = roiPixels;

  if (!w || !h) {
    return null;
  }

  const roiData = workingCtx.getImageData(x, y, w, h);
  return persistImageData(roiData);
}

function persistImageData(imageData) {
  roiCanvas.width = imageData.width;
  roiCanvas.height = imageData.height;
  roiCtx.putImageData(imageData, 0, 0);
  return { dataUrl: roiCanvas.toDataURL('image/png'), width: imageData.width, height: imageData.height };
}

function handleOcrResult(rawText) {
  if (!rawText.trim()) {
    studentNameEl.textContent = 'Not detected';
    studentIdEl.textContent = 'Not detected';
    previewPlaceholder.textContent = 'No readable text';
    return;
  }

  const { name, id } = extractStudentDetails(rawText);
  studentNameEl.textContent = name || 'Not detected';
  studentIdEl.textContent = id || 'Not detected';
  previewPlaceholder.textContent = name && id ? '' : 'Partial match';
}

function extractStudentDetails(text) {
  // Parse the OCR output with loose heuristics so IDs still register across layouts.
  const lines = text
    .split('\n')
    .map((line) => line.replace(/[^A-Za-z0-9\s]/g, '').trim())
    .filter(Boolean);

  const idRegex = /([A-Z]{2,}\d{3,}|\d{5,}|[A-Z0-9]{6,})/;
  const prioritized = lines.find((line) => /(id|no|number)/i.test(line) && idRegex.test(line));
  const loose = lines.find((line) => idRegex.test(line));
  const idLine = prioritized || loose;
  const studentId = idLine ? (idLine.match(idRegex) || [])[0] : '';

  const nameLine = lines.find((line) => /[A-Za-z]{3,}/.test(line) && !/\d/.test(line) && line.split(' ').length >= 2);
  const formattedName = nameLine ? titleCase(nameLine) : '';

  return { name: formattedName, id: studentId }; 
}

function titleCase(input) {
  return input
    .toLowerCase()
    .split(' ')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

function resetScanState() {
  isProcessing = false;
  document.body.classList.remove('scanning');
  setProgress(0);
}

function updateStatus(message, type = 'neutral') {
  scanStatus.textContent = message;
  document.body.classList.toggle('error', type === 'error');
  if (type === 'success') {
    scanStatus.style.color = 'var(--success)';
  } else if (type === 'error') {
    scanStatus.style.color = 'var(--danger)';
  } else {
    scanStatus.style.color = '#fff';
  }
}

function setProgress(value) {
  const clamped = Math.min(100, Math.max(0, value));
  progressBar.style.width = `${clamped}%`;
}

function measureTexture(data) {
  // Returns brightness and contrast to approximate texture changes without heavy CV libs.
  let total = 0;
  let totalSq = 0;
  const len = data.length / 4;

  for (let i = 0; i < data.length; i += 4) {
    const gray = data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
    total += gray;
    totalSq += gray * gray;
  }

  const mean = total / len;
  const variance = totalSq / len - mean * mean;
  return { brightness: mean, texture: Math.sqrt(Math.max(variance, 0)) };
}

function debounce(fn, wait) {
  let timeout;
  return (...args) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn(...args), wait);
  };
}
