export function renderPlaygroundHtml() {
  return `<!DOCTYPE html>
<html lang="km">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Khmer Messenger Chatbot — Local Test</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Khmer:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Noto Sans Khmer", system-ui, -apple-system, sans-serif;
      background: #f0f2f5;
      color: #1c1e21;
      display: flex;
      justify-content: center;
      min-height: 100vh;
      padding: 16px;
    }
    .app {
      width: 100%;
      max-width: 720px;
      height: calc(100vh - 32px);
      background: #fff;
      border-radius: 14px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.08);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    header {
      padding: 14px 18px;
      background: linear-gradient(135deg, #0866ff, #0099ff);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    header h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
    }
    header small {
      display: block;
      opacity: 0.9;
      font-size: 12px;
    }
    .btn-ghost {
      background: rgba(255,255,255,0.2);
      border: 1px solid rgba(255,255,255,0.35);
      color: #fff;
      border-radius: 8px;
      padding: 6px 10px;
      cursor: pointer;
      font-family: inherit;
      font-size: 12px;
    }
    .messages {
      flex: 1;
      padding: 16px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: #f7f8fa;
    }
    .bubble {
      max-width: 82%;
      padding: 10px 14px;
      border-radius: 16px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 14.5px;
    }
    .bubble.user {
      align-self: flex-end;
      background: #0866ff;
      color: #fff;
      border-bottom-right-radius: 4px;
    }
    .bubble.bot {
      align-self: flex-start;
      background: #e4e6eb;
      color: #050505;
      border-bottom-left-radius: 4px;
    }
    .bubble.meta {
      align-self: center;
      background: transparent;
      color: #65676b;
      font-size: 12px;
      padding: 2px 8px;
    }
    .composer {
      border-top: 1px solid #e4e6eb;
      padding: 10px;
      background: #fff;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    input[type="text"] {
      flex: 1;
      padding: 10px 14px;
      border-radius: 20px;
      border: 1px solid #ccd0d5;
      font-family: inherit;
      font-size: 14px;
      outline: none;
    }
    input[type="text"]:focus {
      border-color: #0866ff;
    }
    button.action {
      border: none;
      border-radius: 20px;
      padding: 9px 14px;
      cursor: pointer;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      background: #0866ff;
      color: #fff;
      white-space: nowrap;
    }
    button.action.secondary {
      background: #e4e6eb;
      color: #1c1e21;
    }
    button.action.recording {
      background: #e41e3f;
      color: #fff;
    }
    button.action:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .hint {
      font-size: 12px;
      color: #65676b;
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0 4px;
    }
    label.file-btn {
      background: #e4e6eb;
      color: #1c1e21;
      border-radius: 20px;
      padding: 9px 12px;
      font-size: 13px;
      cursor: pointer;
      white-space: nowrap;
    }
    input[type="file"] { display: none; }
  </style>
</head>
<body>
  <div class="app">
    <header>
      <div>
        <h1>Khmer Messenger Chatbot — Local Test</h1>
        <small>សាកល្បងអានខ្មែរ • ស្តាប់សំឡេងខ្មែរ • ឆ្លើយជាអក្សរខ្មែរ (Free Gemini)</small>
      </div>
      <button class="btn-ghost" id="resetBtn" type="button">សម្អាត (Reset)</button>
    </header>

    <div class="messages" id="messages">
      <div class="bubble bot">សួស្តីបង! 😊 ខ្ញុំជា Chatbot សាកល្បង។ បងអាចវាយអក្សរខ្មែរ ឬចុចប៊ូតុង 🎤 និយាយសំឡេងខ្មែរ ឬផ្ញើឯកសារសំឡេង/រូបភាពបាន។</div>
    </div>

    <div class="composer">
      <div class="row">
        <button class="action secondary" id="micBtn" type="button" title="Record Khmer voice">🎤 ថតសំឡេង</button>
        <label class="file-btn" title="Upload audio or image">
          📎 ឯកសារ
          <input type="file" id="fileInput" accept="audio/*,image/*" />
        </label>
        <input type="text" id="textInput" placeholder="សរសេរសារជាភាសាខ្មែរ ឬអង់គ្លេស..." />
        <button class="action" id="sendBtn" type="button">ផ្ញើ</button>
      </div>
      <div class="hint">
        <span id="statusText">រួចរាល់សម្រាប់សាកល្បង</span>
        <span id="pendingFile"></span>
      </div>
    </div>
  </div>

  <script>
    const messagesEl = document.getElementById('messages');
    const textInput = document.getElementById('textInput');
    const sendBtn = document.getElementById('sendBtn');
    const micBtn = document.getElementById('micBtn');
    const fileInput = document.getElementById('fileInput');
    const resetBtn = document.getElementById('resetBtn');
    const statusText = document.getElementById('statusText');
    const pendingFileEl = document.getElementById('pendingFile');

    const senderId = 'local-playground-user';
    let pendingMedia = null;
    let mediaRecorder = null;
    let audioChunks = [];

    function addBubble(text, kind) {
      const div = document.createElement('div');
      div.className = 'bubble ' + kind;
      div.textContent = text;
      messagesEl.appendChild(div);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return div;
    }

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          resolve(result.includes(',') ? result.split(',')[1] : result);
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    function clearPending() {
      pendingMedia = null;
      fileInput.value = '';
      pendingFileEl.textContent = '';
    }

    async function sendMessage(overrideMedia = null) {
      const text = textInput.value.trim();
      const media = overrideMedia || pendingMedia;
      if (!text && !media) return;

      const labelParts = [];
      if (media) labelParts.push(media.kind === 'audio' ? '🎤 [សារជាសំឡេង]' : '🖼️ [រូបភាព]');
      if (text) labelParts.push(text);
      addBubble(labelParts.join(' '), 'user');

      textInput.value = '';
      if (!overrideMedia) clearPending();
      sendBtn.disabled = true;
      statusText.textContent = media?.kind === 'audio' ? 'កំពុងស្តាប់សំឡេង...' : 'កំពុងគិតចម្លើយ...';

      try {
        const res = await fetch('/api/test-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ senderId, text, media }),
        });
        const data = await res.json();
        if (!res.ok) {
          addBubble('⚠️ Error: ' + (data.error || res.statusText), 'bot');
        } else {
          addBubble(data.reply, 'bot');
          if (data.model) statusText.textContent = 'Model: ' + data.model;
        }
      } catch (err) {
        addBubble('⚠️ Network error: ' + err.message, 'bot');
      } finally {
        sendBtn.disabled = false;
      }
    }

    sendBtn.addEventListener('click', () => sendMessage());
    textInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const isImage = file.type.startsWith('image/');
      const kind = isImage ? 'image' : 'audio';
      const data = await blobToBase64(file);
      pendingMedia = { kind, mimeType: file.type || (isImage ? 'image/jpeg' : 'audio/m4a'), data };
      pendingFileEl.textContent = 'ភ្ជាប់៖ ' + file.name;
    });

    micBtn.addEventListener('click', async () => {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
        micBtn.classList.remove('recording');
        micBtn.textContent = '🎤 ថតសំឡេង';
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        addBubble('⚠️ Browser នេះមិនគាំទ្រការថតសំឡេងទេ។ សូមប្រើប៊ូតុង 📎 ផ្ញើឯកសារសំឡេងជំនួស។', 'meta');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioChunks = [];
        mediaRecorder = new MediaRecorder(stream);
        mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data); };
        mediaRecorder.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          const mimeType = mediaRecorder.mimeType || 'audio/webm';
          const blob = new Blob(audioChunks, { type: mimeType });
          const data = await blobToBase64(blob);
          await sendMessage({ kind: 'audio', mimeType: mimeType.split(';')[0], data });
        };
        mediaRecorder.start();
        micBtn.classList.add('recording');
        micBtn.textContent = '⏹️ បញ្ឈប់ និងផ្ញើ';
        statusText.textContent = 'កំពុងថតសំឡេង... ចុច «បញ្ឈប់ និងផ្ញើ» ពេលនិយាយចប់';
      } catch (err) {
        addBubble('⚠️ មិនអាចបើកម៉ៃក្រូហ្វូនបានទេ៖ ' + err.message, 'meta');
      }
    });

    resetBtn.addEventListener('click', async () => {
      await fetch('/api/test-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ senderId, text: '/reset' }),
      });
      messagesEl.innerHTML = '';
      addBubble('បានសម្អាតប្រវត្តិសន្ទនារួចរាល់! 😊', 'bot');
      statusText.textContent = 'រួចរាល់សម្រាប់សាកល្បង';
    });
  </script>
</body>
</html>`;
}
