(function () {
  'use strict';

  var reduceMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---- animated steppers ---- */
  var steppers = document.querySelectorAll('.stepper');
  Array.prototype.forEach.call(steppers, function (el) {
    var steps = Array.prototype.slice.call(el.querySelectorAll('.step'));
    if (!steps.length) return;
    var caption = el.querySelector('.stepper-caption');
    var progress = el.querySelector('.stepper-progress');
    var playBtn = el.querySelector('.stepper-play');
    var prevBtn = el.querySelector('.stepper-prev');
    var nextBtn = el.querySelector('.stepper-next');
    var i = 0, timer = null;
    var DURATION = 1600;

    function show(n) {
      i = (n + steps.length) % steps.length;
      steps.forEach(function (s, idx) {
        s.classList.toggle('active', idx === i);
      });
      var cur = steps[i];
      if (caption) {
        caption.innerHTML = '<b>' + (i + 1) + ' — ' + cur.dataset.title + '.</b> ' + cur.dataset.desc;
      }
      if (progress) progress.textContent = (i + 1) + ' / ' + steps.length;
    }
    function play() {
      if (timer) return;
      timer = setInterval(function () { show(i + 1); }, DURATION);
      el.classList.add('playing');
      if (playBtn) playBtn.textContent = '⏸ pause';
    }
    function pause() {
      clearInterval(timer);
      timer = null;
      el.classList.remove('playing');
      if (playBtn) playBtn.textContent = '▶ play';
    }

    if (playBtn) playBtn.addEventListener('click', function () { timer ? pause() : play(); });
    if (prevBtn) prevBtn.addEventListener('click', function () { pause(); show(i - 1); });
    if (nextBtn) nextBtn.addEventListener('click', function () { pause(); show(i + 1); });
    steps.forEach(function (s, idx) {
      s.addEventListener('click', function () { pause(); show(idx); });
    });

    show(0);
    if (!reduceMotion) play();
  });

  /* ---- scroll reveal ---- */
  if (!reduceMotion && 'IntersectionObserver' in window) {
    var targets = document.querySelectorAll('main h2, main h3, main pre, main table, main blockquote, main .stepper');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) {
          e.target.classList.add('revealed');
          io.unobserve(e.target);
        }
      });
    }, { threshold: 0.05 });
    Array.prototype.forEach.call(targets, function (el) {
      el.classList.add('reveal');
      io.observe(el);
    });
  }
})();
