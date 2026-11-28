import { OrbBackground } from './orb.js';

document.addEventListener('DOMContentLoaded', () => {
  const canvas = document.getElementById('orbCanvas');
  if (canvas) {
    // Initialize React Bits Orb background
    const orb = new OrbBackground(canvas, {
      hue: 165.0,        // Emerald / cyan hue base
      speed: 0.75,       // Smooth organic rotation speed
      noiseDensity: 2.1, // Rich surface noise contours
      noiseStrength: 0.38,
      glowStrength: 1.35,
      baseRadius: 0.46,
      interactive: true,
      ambient: false
    });

    window.coreaOrb = orb;
  }

  // In-tab navigation handling (stays in the current tab)
  const launchButtons = document.querySelectorAll('.launch-monitor-btn');
  launchButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      // Smoothly navigate within the SAME tab
      document.body.style.transition = 'opacity 0.25s ease';
      document.body.style.opacity = '0';
      setTimeout(() => {
        window.location.href = "monitor.html";
      }, 250);
    });
  });

  // Modal / ethics toggle
  const ethicsTrigger = document.getElementById('ethicsTrigger');
  if (ethicsTrigger) {
    ethicsTrigger.addEventListener('click', (e) => {
      e.preventDefault();
      const disclaimer = document.getElementById('ethicsDrawer');
      if (disclaimer) {
        disclaimer.scrollIntoView({ behavior: 'smooth' });
        disclaimer.style.borderColor = 'rgba(61, 155, 120, 0.8)';
        setTimeout(() => {
          disclaimer.style.borderColor = 'var(--line)';
        }, 1500);
      }
    });
  }
});
