(() => {
  "use strict";

  const STORAGE_PROGRESS = "kttc1_progress_v1";
  const STORAGE_OVERRIDES = "kttc1_user_overrides_v1";
  const STORAGE_SETTINGS = "kttc1_settings_v1";
  const EXAM_SIZE = 20;
  const PASS_SCORE = 16;
  const EXAM_DURATION_SEC = 20 * 60;

  let baseBank = [];
  let bank = [];
  let fixedSets = [];

  let settings = {
    defaultMode: "practice", // "practice" | "exam"
    shuffleOptions: false,
  };

  let progress = {
    // qid -> { attempts, correct, wrong, wrongBank: bool, streakAfterWrong: number }
    questions: {},
    // setId -> { attempts, lastScore, bestScore, total, passed, lastAt }
    sets: {},
  };

  // qid -> { verified_answer, explanation, exclude_from_exam, editedAt }
  let overrides = {};

  // Active Quiz Session State
  let session = null;
  let timerInterval = null;
  let editingQid = null;

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function stripVN(s) {
    return String(s ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffleArray(arr, randFn = Math.random) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(randFn() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // ---------- Storage ----------
  function loadState() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_SETTINGS) || "null");
      if (s && typeof s === "object") settings = { ...settings, ...s };
    } catch {}
    try {
      const p = JSON.parse(localStorage.getItem(STORAGE_PROGRESS) || "null");
      if (p && typeof p === "object") {
        progress.questions = p.questions || {};
        progress.sets = p.sets || {};
      }
    } catch {}
    try {
      const o = JSON.parse(localStorage.getItem(STORAGE_OVERRIDES) || "null");
      if (o && typeof o === "object") overrides = o;
    } catch {}
  }

  function saveSettings() {
    localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(settings));
  }
  function saveProgress() {
    localStorage.setItem(STORAGE_PROGRESS, JSON.stringify(progress));
  }
  function saveOverrides() {
    localStorage.setItem(STORAGE_OVERRIDES, JSON.stringify(overrides));
  }

  // ---------- Bank & Sets Computation ----------
  function rebuildEffectiveBank() {
    bank = baseBank.map((q) => {
      const ov = overrides[q.id];
      if (!ov) return { ...q, _userEdited: false };
      return {
        ...q,
        verified_answer: ov.verified_answer,
        explanation: ov.explanation,
        exclude_from_exam: ov.exclude_from_exam,
        source_tag: ov.exclude_from_exam ? "LOI_DE_THAM_KHAO" : q.source_tag,
        _userEdited: true,
      };
    });
    buildFixedSets();
  }

  function getExamBank() {
    return bank.filter((q) => !q.exclude_from_exam && q.verified_answer);
  }

  function getExcludedBank() {
    return bank.filter((q) => q.exclude_from_exam || !q.verified_answer);
  }

  function getWrongBank() {
    const examIds = new Set(getExamBank().map((q) => q.id));
    return bank.filter(
      (q) => examIds.has(q.id) && progress.questions[q.id] && progress.questions[q.id].wrongBank
    );
  }

  function buildFixedSets() {
    const examQs = getExamBank();
    const total = examQs.length;
    const count = Math.ceil(total / EXAM_SIZE);
    fixedSets = [];
    for (let i = 0; i < count; i++) {
      const slice = examQs.slice(i * EXAM_SIZE, (i + 1) * EXAM_SIZE);
      let paddedCount = 0;
      if (slice.length < EXAM_SIZE && total >= EXAM_SIZE) {
        const needed = EXAM_SIZE - slice.length;
        const usedIds = new Set(slice.map((q) => q.id));
        const pool = examQs.filter((q) => !usedIds.has(q.id));
        const rng = mulberry32(20261226 + i * 97);
        const pad = shuffleArray(pool, rng).slice(0, needed);
        slice.push(...pad);
        paddedCount = pad.length;
      }
      fixedSets.push({
        id: `SET_${i + 1}`,
        index: i + 1,
        title: `Đề số ${i + 1}`,
        questionIds: slice.map((q) => q.id),
        paddedCount,
      });
    }
  }

  function recordQuestionResult(qid, isCorrect) {
    if (!progress.questions[qid]) {
      progress.questions[qid] = {
        attempts: 0,
        correct: 0,
        wrong: 0,
        wrongBank: false,
        streakAfterWrong: 0,
      };
    }
    const st = progress.questions[qid];
    st.attempts += 1;
    if (isCorrect) {
      st.correct += 1;
      if (st.wrongBank) {
        st.streakAfterWrong += 1;
        if (st.streakAfterWrong >= 2) {
          st.wrongBank = false;
          st.streakAfterWrong = 0;
        }
      }
    } else {
      st.wrong += 1;
      st.wrongBank = true;
      st.streakAfterWrong = 0;
    }
    saveProgress();
  }

  // ---------- View Routing ----------
  function showView(name) {
    stopTimer();
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    const map = {
      home: "viewHome",
      sets: "viewSets",
      wrong: "viewWrong",
      browse: "viewBrowse",
      excluded: "viewExcluded",
      quiz: "viewQuiz",
    };
    const target = $(map[name]);
    if (target) target.classList.add("active");
    window.scrollTo({ top: 0, behavior: "instant" });

    if (name === "home") renderHome();
    else if (name === "sets") renderSets();
    else if (name === "wrong") renderWrongBank();
    else if (name === "browse") renderBrowse();
    else if (name === "excluded") renderExcluded();
  }

  // ---------- Render: HOME ----------
  function renderHome() {
    const examQs = getExamBank();
    const exclQs = getExcludedBank();
    const wrongQs = getWrongBank();
    const editedCount = Object.keys(overrides).length;

    const mastered = examQs.filter((q) => {
      const st = progress.questions[q.id];
      return st && st.correct > 0 && !st.wrongBank;
    }).length;
    const passedSets = fixedSets.filter((s) => progress.sets[s.id]?.passed).length;
    const unseenCount = examQs.filter((q) => !progress.questions[q.id]?.attempts).length;
    const fixedAnsCount = examQs.filter((q) => q.status === "DA_SUA_DAP_AN").length;
    const tcvnCount = examQs.filter((q) => q.source_tag === "CHOT_THEO_TCVN").length;

    $("heroStatsLine").textContent =
      `Gồm ${examQs.length} câu thi chuẩn hóa (chia thành ${fixedSets.length} bộ đề 20 câu) và ${exclQs.length} câu lỗi đề tham khảo.`;

    $("heroPills").innerHTML = `
      <span class="pill pill-blue">📚 Ngân hàng thi: ${examQs.length} câu</span>
      <span class="pill pill-green">✓ Đã làm đúng: ${mastered}/${examQs.length}</span>
      <span class="pill pill-amber">✎ Đã sửa đáp án: ${fixedAnsCount}</span>
      <span class="pill pill-purple">⚖ Chốt theo TCVN: ${tcvnCount}</span>
      ${editedCount ? `<span class="pill pill-blue">🛠 Bạn đã chỉnh tay: ${editedCount}</span>` : ""}
    `;

    $("menuDescSets").textContent =
      `Chia toàn bộ ${examQs.length} câu sạch thành ${fixedSets.length} bộ đề 20 câu (đề cuối tự bù cho đủ 20). Đạt ≥ ${PASS_SCORE}/20.`;
    $("menuMetaSets").innerHTML = `
      <span class="pill pill-blue">${fixedSets.length} bộ đề</span>
      <span class="pill pill-green">Đã đạt: ${passedSets}/${fixedSets.length}</span>
    `;
    $("menuMetaRandom").innerHTML = `
      <span class="pill pill-blue">Chưa làm: ${unseenCount} câu</span>
      <span class="pill pill-red">Hay sai: ${wrongQs.length} câu</span>
    `;
    $("menuMetaWrong").innerHTML = wrongQs.length
      ? `<span class="pill pill-red">Đang cần ôn: ${wrongQs.length} câu</span>`
      : `<span class="pill pill-green">✓ Chưa có câu sai nào</span>`;
    $("menuMetaBrowse").innerHTML = `
      <span class="pill pill-green">${examQs.length} câu sạch</span>
      <span class="pill pill-amber">${fixedAnsCount} đã sửa</span>
      <span class="pill pill-purple">${tcvnCount} TCVN</span>
    `;
    $("menuMetaExcluded").innerHTML = `
      <span class="pill pill-amber">${exclQs.length} câu lỗi đề / đa đáp án</span>
    `;

    // Sync controls
    document.querySelectorAll("#defaultModeToggle .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === settings.defaultMode);
    });
    $("chkShuffleOptions").checked = !!settings.shuffleOptions;
  }

  // ---------- Render: SETS ----------
  function renderSets() {
    const grid = $("setsGrid");
    grid.innerHTML = fixedSets
      .map((s) => {
        const rec = progress.sets[s.id];
        let badge = `<span class="pill pill-muted">Chưa làm</span>`;
        let cls = "set-new";
        let scoreLine = "Chưa có điểm gần nhất";
        if (rec) {
          if (rec.passed) {
            badge = `<span class="pill pill-green">Đạt (≥${PASS_SCORE}/20)</span>`;
            cls = "set-pass";
          } else {
            badge = `<span class="pill pill-red">Chưa đạt</span>`;
            cls = "set-fail";
          }
          scoreLine = `Điểm gần nhất: ${rec.lastScore}/${rec.total} • Cao nhất: ${rec.bestScore}/${rec.total} (${rec.attempts} lượt)`;
        }
        const padNote = s.paddedCount
          ? `<br><span class="muted-sm">Gồm ${EXAM_SIZE - s.paddedCount} câu riêng + bù ${s.paddedCount} câu ngẫu nhiên đủ 20</span>`
          : `<br><span class="muted-sm">20 câu riêng biệt theo thứ tự ngân hàng</span>`;

        return `
          <div class="set-card ${cls}">
            <div class="set-card-top">
              <h3>${esc(s.title)}</h3>
              ${badge}
            </div>
            <div class="set-info">
              <div class="set-score">${scoreLine}</div>
              ${padNote}
            </div>
            <div class="set-actions">
              <button class="btn btn-primary" data-start-set="${s.id}" data-mode="exam">⏱ Thi thử 20p</button>
              <button class="btn btn-outline" data-start-set="${s.id}" data-mode="practice">📖 Luyện nhớ</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ---------- Render: WRONG BANK ----------
  function renderWrongBank() {
    const wrongQs = getWrongBank();
    $("btnPracticeWrong").disabled = wrongQs.length === 0;
    const box = $("wrongListContainer");

    if (!wrongQs.length) {
      box.innerHTML = `
        <div class="empty-box">
          <h3>🎉 Tuyệt vời! Không có câu nào trong danh sách hay sai.</h3>
          <p>Khi bạn làm sai bất kỳ câu nào trong lúc Luyện nhớ hoặc Thi thử, câu đó sẽ tự động xuất hiện tại đây để ôn lại cho đến khi đúng 2 lần liên tiếp.</p>
        </div>
      `;
      return;
    }

    box.innerHTML =
      `<div class="result-count">Đang có <strong>${wrongQs.length}</strong> câu cần ôn lại (làm đúng 2 lần liên tiếp sẽ tự gỡ):</div>` +
      `<div class="card-stack">` +
      wrongQs
        .map((q) => {
          const st = progress.questions[q.id] || { wrong: 1, streakAfterWrong: 0 };
          return renderStaticQuestionCard(q, {
            showAnswer: true,
            extraBadges: [
              `<span class="pill pill-red">Sai ${st.wrong} lần</span>`,
              `<span class="pill pill-blue">Đúng liên tiếp: ${st.streakAfterWrong}/2</span>`,
            ],
          });
        })
        .join("") +
      `</div>`;
  }

  // ---------- Render: BROWSE & EXCLUDED ----------
  function populateSourceSelects() {
    const allSources = Array.from(new Set(bank.flatMap((q) => q.source_sets || [q.primary_source])));
    const optsHtml =
      `<option value="ALL">Tất cả nguồn đề</option>` +
      allSources.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
    $("browseSourceFilter").innerHTML = optsHtml;
    $("excludedSourceFilter").innerHTML = optsHtml;
  }

  function getFilteredBrowseQuestions() {
    const kw = stripVN($("browseSearch").value.trim());
    const src = $("browseSourceFilter").value;
    const tag = $("browseTagFilter").value;

    return getExamBank().filter((q) => {
      if (src !== "ALL" && !(q.source_sets || [q.primary_source]).includes(src)) return false;
      if (tag === "DA_SUA_DAP_AN" && q.status !== "DA_SUA_DAP_AN") return false;
      if (tag === "CHOT_THEO_TCVN" && q.source_tag !== "CHOT_THEO_TCVN") return false;
      if (tag === "XAC_NHAN_SLIDE" && q.source_tag !== "XAC_NHAN_SLIDE") return false;
      if (tag === "HAS_DIAGRAM" && !q.has_diagram) return false;
      if (tag === "USER_EDITED" && !q._userEdited) return false;
      if (kw) {
        const hay = stripVN(
          [
            q.id,
            q.question,
            Object.values(q.options).join(" "),
            q.explanation,
            (q.sources || []).join(" "),
            (q.reference_citations || []).join(" "),
          ].join(" ")
        );
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function renderBrowse() {
    const list = getFilteredBrowseQuestions();
    const showAns = $("chkShowAnswersBrowse").checked;
    $("browseCount").textContent = `Hiển thị ${list.length} / ${getExamBank().length} câu hỏi sạch`;
    $("btnPracticeFiltered").disabled = list.length === 0;

    if (!list.length) {
      $("browseList").innerHTML = `<div class="empty-box">Không tìm thấy câu hỏi nào khớp bộ lọc.</div>`;
      return;
    }

    $("browseList").innerHTML = list
      .map((q) => renderStaticQuestionCard(q, { showAnswer: showAns }))
      .join("");
  }

  function renderExcluded() {
    const kw = stripVN($("excludedSearch").value.trim());
    const src = $("excludedSourceFilter").value;
    const allExcl = getExcludedBank();

    const list = allExcl.filter((q) => {
      if (src !== "ALL" && !(q.source_sets || [q.primary_source]).includes(src)) return false;
      if (kw) {
        const hay = stripVN(
          [q.id, q.question, Object.values(q.options).join(" "), q.explanation, (q.sources || []).join(" ")].join(" ")
        );
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    $("excludedCount").textContent = `Hiển thị ${list.length} / ${allExcl.length} câu lỗi đề / cần tham khảo`;
    if (!list.length) {
      $("excludedList").innerHTML = `<div class="empty-box">Không có câu lỗi đề nào khớp bộ lọc.</div>`;
      return;
    }
    $("excludedList").innerHTML = list
      .map((q) => renderStaticQuestionCard(q, { showAnswer: true, isExcluded: true }))
      .join("");
  }

  function renderStaticQuestionCard(q, { showAnswer = true, isExcluded = false, extraBadges = [] } = {}) {
    let cardCls = "browse-card";
    if (isExcluded) cardCls += " is-excluded";
    else if (q.status === "DA_SUA_DAP_AN") cardCls += " is-fixed";
    else if (q.source_tag === "CHOT_THEO_TCVN") cardCls += " is-tcvn";

    const badges = [`<span class="pill pill-blue">${esc(q.sources.join(" • "))}</span>`];
    if (isExcluded) {
      badges.push(`<span class="pill pill-red">⚠ Lỗi đề / Tham khảo</span>`);
      if (q.original_answer) badges.push(`<span class="pill pill-amber">Ảnh gốc: ${esc(q.original_answer)}</span>`);
    } else {
      if (q.status === "DA_SUA_DAP_AN") {
        badges.push(`<span class="pill pill-amber">Đã sửa từ ${esc(q.original_answer || "—")} → ${esc(q.verified_answer)}</span>`);
      }
      if (q.source_tag === "CHOT_THEO_TCVN") {
        badges.push(`<span class="pill pill-purple">Chốt theo TCVN</span>`);
      }
    }
    if (q._userEdited) badges.push(`<span class="pill pill-green">✎ Đã sửa tay</span>`);
    badges.push(...extraBadges);

    const imgHtml = q.has_diagram && q.diagram_asset
      ? `<div class="q-diagram-box"><img src="${esc(q.diagram_asset)}" class="zoomable-img" alt="Hình minh họa" /></div>`
      : "";

    const optsHtml = ["A", "B", "C", "D"]
      .map((k) => {
        let cls = "browse-opt";
        let tag = "";
        if (showAnswer && !isExcluded && q.verified_answer === k) {
          cls += " opt-right";
          tag = " ✓";
        } else if (isExcluded && q.original_answer === k) {
          cls += " opt-orig-warn";
          tag = " (Gốc trên ảnh)";
        }
        return `<div class="${cls}"><strong>${k}.</strong> ${esc(q.options[k])}${tag}</div>`;
      })
      .join("");

    const citesHtml = (q.reference_citations || []).length
      ? `<div class="exp-cites">${q.reference_citations.map((c) => `<span class="cite-tag">${esc(c)}</span>`).join("")}</div>`
      : "";

    const expHtml = showAnswer
      ? `<div class="browse-exp"><strong>Giải thích &amp; Căn cứ:</strong>\n${esc(
          [q.calculation_steps ? `Tính toán: ${q.calculation_steps}` : "", q.explanation].filter(Boolean).join("\n")
        )}${citesHtml}</div>`
      : "";

    return `
      <div class="${cardCls}">
        <div class="browse-top">
          <div class="q-badges">${badges.join("")}</div>
          <div class="q-top-right">
            <span class="q-img-tag">${esc((q.image_refs || [q.image_ref]).join(", "))}</span>
            <button class="btn btn-outline btn-xs" data-edit-qid="${esc(q.id)}">✎ Sửa nhanh</button>
          </div>
        </div>
        <div class="browse-q">${esc(q.question)}</div>
        ${imgHtml}
        <div class="browse-opts">${optsHtml}</div>
        ${expHtml}
      </div>
    `;
  }

  // ---------- Quiz Engine ----------
  function buildOptionOrder(q, doShuffle) {
    const origKeys = ["A", "B", "C", "D"];
    if (!doShuffle || !q.allow_shuffle_options) {
      return origKeys.map((origKey, idx) => ({
        displayKey: origKeys[idx],
        origKey,
        text: q.options[origKey],
      }));
    }
    const shuffled = shuffleArray(origKeys);
    return shuffled.map((origKey, idx) => ({
      displayKey: origKeys[idx],
      origKey,
      text: q.options[origKey],
    }));
  }

  function startQuiz({ title, mode, questions, setId = null, note = "" }) {
    if (!questions.length) {
      showToast("Không có câu hỏi nào để bắt đầu.");
      return;
    }
    const doShuffle = !!settings.shuffleOptions;
    const items = questions.map((q) => ({
      qid: q.id,
      optionMap: buildOptionOrder(q, doShuffle),
      selectedOrigKey: null,
      graded: false,
      isCorrect: null,
    }));

    session = {
      title,
      mode, // "practice" | "exam"
      setId,
      note,
      doShuffle,
      items,
      currentIndex: 0,
      submitted: false,
      filterWrongOnly: false,
      startedAt: Date.now(),
      remainingSec: EXAM_DURATION_SEC,
    };

    showView("quiz");
    if (mode === "exam") startTimer();
    renderQuizAll();
  }

  function startRandomQuiz() {
    const examQs = getExamBank();
    const unseen = shuffleArray(examQs.filter((q) => !progress.questions[q.id]?.attempts));
    const wrong = shuffleArray(examQs.filter((q) => progress.questions[q.id]?.wrongBank));
    const others = shuffleArray(
      examQs.filter((q) => progress.questions[q.id]?.attempts && !progress.questions[q.id]?.wrongBank)
    );

    // Prioritize wrong + unseen up to 20
    const picked = [];
    const seenIds = new Set();
    const takeFrom = (arr, maxTake) => {
      for (const q of arr) {
        if (picked.length >= EXAM_SIZE || maxTake <= 0) break;
        if (!seenIds.has(q.id)) {
          seenIds.add(q.id);
          picked.push(q);
          maxTake--;
        }
      }
    };

    takeFrom(wrong, Math.min(wrong.length, 10));
    takeFrom(unseen, EXAM_SIZE - picked.length);
    takeFrom(wrong, EXAM_SIZE - picked.length);
    takeFrom(others, EXAM_SIZE - picked.length);

    const priorityCount = picked.filter(
      (q) => !progress.questions[q.id]?.attempts || progress.questions[q.id]?.wrongBank
    ).length;

    startQuiz({
      title: `Đề ngẫu nhiên (${picked.length} câu)`,
      mode: settings.defaultMode,
      questions: shuffleArray(picked),
      note: `Đã ưu tiên bốc ${priorityCount}/${picked.length} câu chưa làm hoặc hay sai`,
    });
  }

  function startTimer() {
    stopTimer();
    updateTimerUI();
    timerInterval = setInterval(() => {
      if (!session || session.submitted) {
        stopTimer();
        return;
      }
      session.remainingSec -= 1;
      updateTimerUI();
      if (session.remainingSec <= 0) {
        stopTimer();
        showToast("Hết giờ làm bài! Hệ thống tự động nộp bài.");
        submitQuiz();
      }
    }, 1000);
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function updateTimerUI() {
    if (!session || session.mode !== "exam") {
      $("quizTimerBox").classList.add("hidden");
      return;
    }
    $("quizTimerBox").classList.remove("hidden");
    const s = Math.max(0, session.remainingSec);
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    $("quizTimerText").textContent = `${mm}:${ss}`;
    $("quizTimerBox").classList.toggle("urgent", s <= 180 && !session.submitted);
  }

  function getQuestionById(qid) {
    return bank.find((q) => q.id === qid);
  }

  function selectOption(displayKey) {
    if (!session) return;
    const item = session.items[session.currentIndex];
    const q = getQuestionById(item.qid);
    if (!q) return;

    // In practice mode, once graded, don't overwrite answer; in exam mode, locked after submit
    if (session.submitted) return;
    if (session.mode === "practice" && item.graded) return;

    const chosen = item.optionMap.find((o) => o.displayKey === displayKey);
    if (!chosen) return;

    item.selectedOrigKey = chosen.origKey;

    if (session.mode === "practice") {
      item.graded = true;
      item.isCorrect = chosen.origKey === q.verified_answer;
      recordQuestionResult(q.id, item.isCorrect);
    }

    renderQuizAll();
  }

  function submitQuiz() {
    if (!session || session.submitted) return;
    stopTimer();
    session.submitted = true;

    let correctCount = 0;
    let answeredCount = 0;
    for (const item of session.items) {
      const q = getQuestionById(item.qid);
      if (item.selectedOrigKey) answeredCount += 1;
      const ok = !!q && item.selectedOrigKey === q.verified_answer;
      // Record stats if not already graded in practice mode
      if (!item.graded) {
        item.graded = true;
        item.isCorrect = ok;
        if (session.mode === "exam" || item.selectedOrigKey) {
          recordQuestionResult(q.id, ok);
        }
      }
      if (item.isCorrect) correctCount += 1;
    }

    const total = session.items.length;
    const passThreshold = total === EXAM_SIZE ? PASS_SCORE : Math.ceil(total * 0.8);
    const passed = correctCount >= passThreshold;

    if (session.setId) {
      const prev = progress.sets[session.setId] || { attempts: 0, bestScore: 0 };
      progress.sets[session.setId] = {
        attempts: prev.attempts + 1,
        lastScore: correctCount,
        bestScore: Math.max(prev.bestScore, correctCount),
        total,
        passed: passed || !!prev.passed,
        lastAt: Date.now(),
      };
      saveProgress();
    }

    const elapsedSec = Math.round((Date.now() - session.startedAt) / 1000);
    const em = Math.floor(elapsedSec / 60);
    const es = String(elapsedSec % 60).padStart(2, "0");

    const banner = $("quizResultBanner");
    banner.className = `result-banner ${passed ? "res-pass" : "res-fail"}`;
    banner.innerHTML = `
      <div>
        <h3>${passed ? "✅ ĐẠT YÊU CẦU" : "❌ CHƯA ĐẠT"} — Kết quả: ${correctCount} / ${total} câu đúng</h3>
        <p>Đã trả lời: ${answeredCount}/${total} • Sai/bỏ trống: ${total - correctCount} • Thời gian: ${em} phút ${es} giây (Mốc đạt: ≥ ${passThreshold}/${total})</p>
      </div>
      <div class="header-btns">
        <button class="btn btn-outline btn-sm" id="btnBannerWrongOnly">Xem câu sai (${total - correctCount})</button>
        <button class="btn btn-primary btn-sm" id="btnBannerRetry">↻ Làm lại</button>
      </div>
    `;
    banner.classList.remove("hidden");

    $("btnBannerWrongOnly").onclick = toggleWrongOnlyFilter;
    $("btnBannerRetry").onclick = retryCurrentQuiz;

    renderQuizAll();
  }

  function toggleWrongOnlyFilter() {
    if (!session) return;
    session.filterWrongOnly = !session.filterWrongOnly;
    if (session.filterWrongOnly) {
      const firstWrong = session.items.findIndex((it) => !it.isCorrect);
      if (firstWrong >= 0) session.currentIndex = firstWrong;
      else {
        session.filterWrongOnly = false;
        showToast("Bạn làm đúng 100%, không có câu sai!");
      }
    }
    renderQuizAll();
  }

  function retryCurrentQuiz() {
    if (!session) return;
    const qs = session.items.map((it) => getQuestionById(it.qid)).filter(Boolean);
    startQuiz({
      title: session.title,
      mode: session.mode,
      questions: qs,
      setId: session.setId,
      note: session.note,
    });
  }

  function renderQuizAll() {
    if (!session) return;
    const item = session.items[session.currentIndex];
    const q = getQuestionById(item.qid);
    const total = session.items.length;

    // Topbar info
    $("quizTitle").textContent = session.title;
    $("quizModeBadge").textContent = session.mode === "exam" ? "⏱ Thi thử 20p" : "📖 Luyện nhớ";
    $("quizModeBadge").className = `pill ${session.mode === "exam" ? "pill-purple" : "pill-blue"}`;

    const isShuffledThisQ = session.doShuffle && q.allow_shuffle_options;
    $("quizShuffleBadge").textContent = session.doShuffle
      ? isShuffledThisQ
        ? "🔀 Đã xáo trộn A–D"
        : "🔒 Câu này giữ nguyên A–D"
      : "Giữ thứ tự A–D";

    const answeredCount = session.items.filter((it) => it.selectedOrigKey !== null).length;
    const correctSoFar = session.items.filter((it) => it.graded && it.isCorrect).length;
    $("quizLiveStats").textContent =
      session.mode === "practice" || session.submitted
        ? `Đúng: ${correctSoFar}/${total} • Đã làm: ${answeredCount}/${total}`
        : `Đã chọn: ${answeredCount}/${total}`;
    $("sidebarProgress").textContent = `${answeredCount} / ${total}`;
    updateTimerUI();

    if (!session.submitted) $("quizResultBanner").classList.add("hidden");

    // Badges on active question
    const badges = [
      `<span class="pill pill-blue">Câu ${session.currentIndex + 1} / ${total}</span>`,
      `<span class="pill pill-muted">${esc(q.sources.join(" • "))}</span>`,
    ];
    if (q.status === "DA_SUA_DAP_AN") {
      badges.push(`<span class="pill pill-amber">Đã sửa từ ${esc(q.original_answer || "—")}</span>`);
    }
    if (q.source_tag === "CHOT_THEO_TCVN") {
      badges.push(`<span class="pill pill-purple">Chốt theo TCVN</span>`);
    }
    if (q._userEdited) {
      badges.push(`<span class="pill pill-green">✎ Đã sửa tay</span>`);
    }
    const pst = progress.questions[q.id];
    if (pst && pst.wrongBank) {
      badges.push(`<span class="pill pill-red">Hay sai • Đúng liên tiếp ${pst.streakAfterWrong}/2</span>`);
    }
    $("qBadges").innerHTML = badges.join("");
    $("qImgTag").textContent = (q.image_refs || [q.image_ref]).join(", ");

    // Question text & diagram
    $("qText").textContent = q.question;
    if (q.has_diagram && q.diagram_asset) {
      $("qDiagramImg").src = q.diagram_asset;
      $("qDiagramBox").classList.remove("hidden");
    } else {
      $("qDiagramBox").classList.add("hidden");
    }

    // Options
    const reveal = session.submitted || (session.mode === "practice" && item.graded);
    $("qOptions").innerHTML = item.optionMap
      .map((opt) => {
        let cls = "opt-btn";
        if (reveal) {
          if (opt.origKey === q.verified_answer) cls += " correct";
          else if (opt.origKey === item.selectedOrigKey && opt.origKey !== q.verified_answer) cls += " wrong";
        } else if (opt.origKey === item.selectedOrigKey) {
          cls += " selected";
        }
        const dis = reveal ? "disabled" : "";
        return `
          <button type="button" class="${cls}" data-opt-key="${opt.displayKey}" ${dis}>
            <span class="opt-key">${opt.displayKey}</span>
            <span class="opt-label">${esc(opt.text)}</span>
          </button>
        `;
      })
      .join("");

    // Explanation box
    if (reveal) {
      const correctDisplay =
        item.optionMap.find((o) => o.origKey === q.verified_answer)?.displayKey || q.verified_answer;
      const lines = [];
      lines.push(`Đáp án đúng: ${correctDisplay}. ${q.options[q.verified_answer] || ""}`);
      if (q.reason_changed) lines.push(`Lý do sửa: ${q.reason_changed}`);
      if (q.calculation_steps) lines.push(`Phép tính: ${q.calculation_steps}`);
      if (q.explanation) lines.push(`Giải thích: ${q.explanation}`);
      $("qExplanationBody").textContent = lines.join("\n\n");
      $("qExplanationCites").innerHTML = (q.reference_citations || [])
        .map((c) => `<span class="cite-tag">${esc(c)}</span>`)
        .join("");
      $("qExplanationBox").classList.remove("hidden");
    } else {
      $("qExplanationBox").classList.add("hidden");
    }

    // Sidebar 20-cell Grid
    $("qNumberGrid").innerHTML = session.items
      .map((it, idx) => {
        if (session.filterWrongOnly && it.isCorrect) return "";
        let cls = "q-cell";
        if (idx === session.currentIndex) cls += " current";
        if (it.graded) cls += it.isCorrect ? " cell-ok" : " cell-err";
        else if (it.selectedOrigKey !== null) cls += " cell-chosen";
        return `<button type="button" class="${cls}" data-jump-idx="${idx}">${idx + 1}</button>`;
      })
      .join("");

    // Nav & Sidebar Action Buttons
    $("btnPrevQ").disabled = session.currentIndex === 0;
    $("btnNextQ").disabled = session.currentIndex === total - 1;

    $("btnSubmitQuiz").classList.toggle("hidden", session.submitted);
    $("btnSubmitQuiz").textContent =
      session.mode === "exam" ? "✓ Nộp bài & Chấm điểm" : "✓ Kết thúc & Tổng kết";

    $("btnFilterWrongOnly").classList.toggle("hidden", !session.submitted);
    $("btnFilterWrongOnly").textContent = session.filterWrongOnly
      ? "Hiện lại tất cả câu"
      : "Chỉ xem câu sai";
    $("btnRetryQuiz").classList.toggle("hidden", !session.submitted);
  }

  function moveQuestion(delta) {
    if (!session) return;
    const total = session.items.length;
    let next = session.currentIndex + delta;
    while (next >= 0 && next < total) {
      if (!session.filterWrongOnly || !session.items[next].isCorrect) {
        session.currentIndex = next;
        renderQuizAll();
        return;
      }
      next += delta;
    }
  }

  // ---------- Quick Edit Modal ----------
  function openEditModal(qid) {
    const q = getQuestionById(qid);
    if (!q) return;
    editingQid = qid;
    $("editQPreview").textContent = `[${q.sources.join(" • ")}] ${q.question}`;

    const curAns = q.verified_answer || "";
    $("editAnsRadios").innerHTML = ["A", "B", "C", "D"]
      .map(
        (k) => `
      <label class="edit-ans-opt">
        <input type="radio" name="editAns" value="${k}" ${curAns === k ? "checked" : ""} />
        <span><strong>${k}.</strong> ${esc(q.options[k])}</span>
      </label>
    `
      )
      .join("");

    $("editExpInput").value = q.explanation || "";
    $("editExcludeChk").checked = !!q.exclude_from_exam;
    $("btnRevertEdit").classList.toggle("hidden", !overrides[qid]);
    $("editModal").classList.remove("hidden");
  }

  function closeEditModal() {
    editingQid = null;
    $("editModal").classList.add("hidden");
  }

  function saveEditModal() {
    if (!editingQid) return;
    const checked = document.querySelector("input[name='editAns']:checked");
    const excl = $("editExcludeChk").checked;
    const ans = checked ? checked.value : null;
    if (!excl && !ans) {
      showToast("Vui lòng chọn 1 đáp án đúng (hoặc tick đưa vào câu lỗi đề).");
      return;
    }
    overrides[editingQid] = {
      verified_answer: excl ? null : ans,
      explanation: $("editExpInput").value.trim(),
      exclude_from_exam: excl,
      editedAt: Date.now(),
    };
    saveOverrides();
    rebuildEffectiveBank();

    // If inside an active quiz and already graded, re-evaluate correctness
    if (session) {
      const it = session.items.find((x) => x.qid === editingQid);
      if (it && it.graded) {
        const updatedQ = getQuestionById(editingQid);
        it.isCorrect = it.selectedOrigKey === updatedQ?.verified_answer;
      }
      renderQuizAll();
    } else {
      // Refresh active non-quiz view
      if ($("viewBrowse").classList.contains("active")) renderBrowse();
      if ($("viewExcluded").classList.contains("active")) renderExcluded();
      if ($("viewWrong").classList.contains("active")) renderWrongBank();
      if ($("viewHome").classList.contains("active")) renderHome();
    }

    closeEditModal();
    showToast("Đã lưu sửa đáp án vào trình duyệt (có thể bấm 'Xuất bank_clean.json').");
  }

  function revertEditModal() {
    if (!editingQid) return;
    delete overrides[editingQid];
    saveOverrides();
    rebuildEffectiveBank();
    closeEditModal();
    if (session) renderQuizAll();
    else {
      if ($("viewBrowse").classList.contains("active")) renderBrowse();
      if ($("viewExcluded").classList.contains("active")) renderExcluded();
      if ($("viewWrong").classList.contains("active")) renderWrongBank();
      if ($("viewHome").classList.contains("active")) renderHome();
    }
    showToast("Đã khôi phục đáp án gốc cho câu này.");
  }

  function exportCleanJson() {
    const cleanOut = bank.map(({ _userEdited, ...rest }) => rest);
    const blob = new Blob([JSON.stringify(cleanOut, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "bank_clean.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Đã xuất file bank_clean.json mới nhất!");
  }

  // ---------- Image Lightbox ----------
  function openImgModal(src) {
    $("imgModalTarget").src = src;
    $("imgModal").classList.remove("hidden");
  }

  // ---------- Event Wiring ----------
  function wireEvents() {
    $("btnHomeLogo").onclick = () => showView("home");
    $("btnGoHome").onclick = () => showView("home");
    $("btnExportJson").onclick = exportCleanJson;
    $("btnResetProgress").onclick = () => {
      if (!confirm("Bạn có chắc muốn xóa toàn bộ tiến độ làm bài và danh sách câu hay sai không? (Các đáp án bạn sửa tay vẫn được giữ lại.)")) {
        return;
      }
      progress = { questions: {}, sets: {} };
      saveProgress();
      showToast("Đã đặt lại toàn bộ tiến độ học tập.");
      showView("home");
    };

    // Home toggles
    document.querySelectorAll("#defaultModeToggle .seg-btn").forEach((btn) => {
      btn.onclick = () => {
        settings.defaultMode = btn.dataset.mode;
        saveSettings();
        renderHome();
      };
    });
    $("chkShuffleOptions").onchange = (e) => {
      settings.shuffleOptions = e.target.checked;
      saveSettings();
    };

    // Navigation buttons/cards
    document.addEventListener("click", (e) => {
      const navEl = e.target.closest("[data-nav]");
      if (navEl) {
        showView(navEl.dataset.nav);
        return;
      }
      const setBtn = e.target.closest("[data-start-set]");
      if (setBtn) {
        const s = fixedSets.find((x) => x.id === setBtn.dataset.startSet);
        if (s) {
          const qs = s.questionIds.map((id) => getQuestionById(id)).filter(Boolean);
          startQuiz({ title: s.title, mode: setBtn.dataset.mode, questions: qs, setId: s.id });
        }
        return;
      }
      const editBtn = e.target.closest("[data-edit-qid]");
      if (editBtn) {
        openEditModal(editBtn.dataset.editQid);
        return;
      }
      const optBtn = e.target.closest("[data-opt-key]");
      if (optBtn) {
        selectOption(optBtn.dataset.optKey);
        return;
      }
      const jumpBtn = e.target.closest("[data-jump-idx]");
      if (jumpBtn && session) {
        session.currentIndex = Number(jumpBtn.dataset.jumpIdx);
        renderQuizAll();
        return;
      }
      if (e.target.classList.contains("zoomable-img")) {
        openImgModal(e.target.src);
      }
    });

    $("btnStartRandom").onclick = startRandomQuiz;

    $("btnPracticeWrong").onclick = () => {
      const wrongQs = getWrongBank();
      startQuiz({
        title: `Ôn câu hay sai (${wrongQs.length} câu)`,
        mode: "practice",
        questions: shuffleArray(wrongQs),
      });
    };

    $("btnPracticeFiltered").onclick = () => {
      const list = getFilteredBrowseQuestions();
      startQuiz({
        title: `Luyện theo bộ lọc (${list.length} câu)`,
        mode: "practice",
        questions: list,
      });
    };

    // Browse & Excluded filters
    $("browseSearch").oninput = renderBrowse;
    $("browseSourceFilter").onchange = renderBrowse;
    $("browseTagFilter").onchange = renderBrowse;
    $("chkShowAnswersBrowse").onchange = renderBrowse;
    $("excludedSearch").oninput = renderExcluded;
    $("excludedSourceFilter").onchange = renderExcluded;

    // Quiz controls
    $("btnQuitQuiz").onclick = () => {
      if (session && session.mode === "exam" && !session.submitted) {
        if (!confirm("Bài thi đang chạy, bạn có chắc muốn thoát không?")) return;
      }
      session = null;
      showView("home");
    };
    $("btnPrevQ").onclick = () => moveQuestion(-1);
    $("btnNextQ").onclick = () => moveQuestion(1);
    $("btnSubmitQuiz").onclick = () => {
      if (!session) return;
      const unanswered = session.items.filter((it) => !it.selectedOrigKey).length;
      if (session.mode === "exam" && unanswered > 0) {
        if (!confirm(`Còn ${unanswered} câu chưa chọn đáp án. Bạn vẫn muốn nộp bài?`)) return;
      }
      submitQuiz();
    };
    $("btnFilterWrongOnly").onclick = toggleWrongOnlyFilter;
    $("btnRetryQuiz").onclick = retryCurrentQuiz;
    $("btnQuickEdit").onclick = () => {
      if (session) openEditModal(session.items[session.currentIndex].qid);
    };
    $("qDiagramImg").onclick = () => openImgModal($("qDiagramImg").src);

    // Edit Modal
    $("btnCloseEditModal").onclick = closeEditModal;
    $("btnCancelEdit").onclick = closeEditModal;
    $("btnSaveEdit").onclick = saveEditModal;
    $("btnRevertEdit").onclick = revertEditModal;
    $("editModal").onclick = (e) => {
      if (e.target === $("editModal")) closeEditModal();
    };

    // Image Modal
    $("btnCloseImgModal").onclick = () => $("imgModal").classList.add("hidden");
    $("imgModal").onclick = (e) => {
      if (e.target === $("imgModal")) $("imgModal").classList.add("hidden");
    };

    // Keyboard Shortcuts (1-4, A-D, ArrowLeft, ArrowRight, Escape)
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeEditModal();
        $("imgModal").classList.add("hidden");
        return;
      }
      // Ignore shortcuts while typing in inputs/textareas or modal open
      const tag = (e.target.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if (!$("editModal").classList.contains("hidden") || !$("imgModal").classList.contains("hidden")) return;
      if (!$("viewQuiz").classList.contains("active") || !session) return;

      const key = e.key.toUpperCase();
      if (key === "1" || key === "A") selectOption("A");
      else if (key === "2" || key === "B") selectOption("B");
      else if (key === "3" || key === "C") selectOption("C");
      else if (key === "4" || key === "D") selectOption("D");
      else if (e.key === "ArrowLeft") {
        e.preventDefault();
        moveQuestion(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        moveQuestion(1);
      }
    });
  }

  // ---------- Bootstrap ----------
  async function init() {
    loadState();

    // Prefer HTTP fetch of bank_clean.json when hosted locally; fall back to preloaded window.BANK_CLEAN_DATA for file://
    let loaded = null;
    if (location.protocol.startsWith("http")) {
      try {
        const res = await fetch("bank_clean.json", { cache: "no-store" });
        if (res.ok) loaded = await res.json();
      } catch {}
    }
    if (!loaded && Array.isArray(window.BANK_CLEAN_DATA)) {
      loaded = window.BANK_CLEAN_DATA;
    }
    if (!loaded) {
      $("heroStatsLine").textContent = "Lỗi: Không tải được bank_clean.json / bank_data.js.";
      return;
    }

    baseBank = loaded;
    rebuildEffectiveBank();
    populateSourceSelects();
    wireEvents();
    showView("home");
  }

  document.addEventListener("DOMContentLoaded", init);
})();
