<script setup lang="ts">
import {useId} from "vue";
import type {Kind} from "./contract";
const {kind}=defineProps<{kind:Exclude<Kind,"microapp">}>();
const uid=useId();
</script>

<template>
  <!-- 复刻 0.10.7 MarketArt 的固定几何与原动效类；渐变引用按当前组件实例隔离。 -->
  <div class="mkt-art" :data-kind="kind" aria-hidden="true">
    <svg v-if="kind==='plugin'" class="mkt-art-svg" viewBox="0 0 272 144" aria-hidden="true">
      <defs>
        <linearGradient :id="'g-'+uid+'-amber'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#FFD66B"/>
          <stop offset="1" stop-color="#EE9308"/>
        </linearGradient>
        <linearGradient :id="'g-'+uid+'-violet'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#BFA8FF"/>
          <stop offset="1" stop-color="#6C49E4"/>
        </linearGradient>
        <linearGradient :id="'g-'+uid+'-teal'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#6BE8D5"/>
          <stop offset="1" stop-color="#12A092"/>
        </linearGradient>
        <linearGradient :id="'g-'+uid+'-sky'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#86D0FF"/>
          <stop offset="1" stop-color="#2084DC"/>
        </linearGradient>
        <linearGradient :id="'g-'+uid+'-green'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#86E8A2"/>
          <stop offset="1" stop-color="#22A458"/>
        </linearGradient>
        <linearGradient :id="'g-'+uid+'-cyan'" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="oklch(84% 0.09 215)"/>
          <stop offset="1" stop-color="oklch(56% 0.11 215)"/>
        </linearGradient>
        <clipPath :id="'c-'+uid+'-0'">
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 22.8A7 7 0 1 1 54 31.2L54 44A10 10 0 0 1 44 54L36.12 54A9.6 9.6 0 1 0 17.88 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z"/>
        </clipPath>
        <clipPath :id="'c-'+uid+'-1'">
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L31.2 54A7 7 0 1 1 22.8 54L10 54A10 10 0 0 1 0 44L0 36.12A9.6 9.6 0 1 0 0 17.88L0 10A10 10 0 0 1 10 0Z"/>
        </clipPath>
        <clipPath :id="'c-'+uid+'-2'">
          <path d="M10 0L22.8 0A7 7 0 1 1 31.2 0L44 0A10 10 0 0 1 54 10L54 17.88A9.6 9.6 0 1 0 54 36.12L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z"/>
        </clipPath>
        <clipPath :id="'c-'+uid+'-3'">
          <path d="M10 0L17.88 0A9.6 9.6 0 1 0 36.12 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 31.2A7 7 0 1 1 0 22.8L0 10A10 10 0 0 1 10 0Z"/>
        </clipPath>
      </defs>
      <ellipse cx="136" cy="131" rx="64" ry="6.5" fill="#000" opacity="0.1"/>
      <g transform="translate(80.7 10)">
        <g>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 22.8A7 7 0 1 1 54 31.2L54 44A10 10 0 0 1 44 54L36.12 54A9.6 9.6 0 1 0 17.88 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" transform="translate(0 4.5)" fill="#4B31B3"/>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 22.8A7 7 0 1 1 54 31.2L54 44A10 10 0 0 1 44 54L36.12 54A9.6 9.6 0 1 0 17.88 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" :fill="'url(#g-'+uid+'-violet)'"/>
          <g :clip-path="'url(#c-'+uid+'-0)'">
            <path d="M0 0H54L0 54Z" fill="#fff" opacity="0.2"/>
            <path d="M0 47H54V54H0Z" fill="#000" opacity="0.05"/>
          </g>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 22.8A7 7 0 1 1 54 31.2L54 44A10 10 0 0 1 44 54L36.12 54A9.6 9.6 0 1 0 17.88 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
        </g>
      </g>
      <g transform="translate(137.3 10)">
        <g>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L31.2 54A7 7 0 1 1 22.8 54L10 54A10 10 0 0 1 0 44L0 36.12A9.6 9.6 0 1 0 0 17.88L0 10A10 10 0 0 1 10 0Z" transform="translate(0 4.5)" fill="#0B746A"/>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L31.2 54A7 7 0 1 1 22.8 54L10 54A10 10 0 0 1 0 44L0 36.12A9.6 9.6 0 1 0 0 17.88L0 10A10 10 0 0 1 10 0Z" :fill="'url(#g-'+uid+'-teal)'"/>
          <g :clip-path="'url(#c-'+uid+'-1)'">
            <path d="M0 0H54L0 54Z" fill="#fff" opacity="0.2"/>
            <path d="M0 47H54V54H0Z" fill="#000" opacity="0.05"/>
          </g>
          <path d="M10 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L31.2 54A7 7 0 1 1 22.8 54L10 54A10 10 0 0 1 0 44L0 36.12A9.6 9.6 0 1 0 0 17.88L0 10A10 10 0 0 1 10 0Z" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
        </g>
      </g>
      <g transform="translate(80.7 66.6)">
        <g>
          <path d="M10 0L22.8 0A7 7 0 1 1 31.2 0L44 0A10 10 0 0 1 54 10L54 17.88A9.6 9.6 0 1 0 54 36.12L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" transform="translate(0 4.5)" fill="#165FA6"/>
          <path d="M10 0L22.8 0A7 7 0 1 1 31.2 0L44 0A10 10 0 0 1 54 10L54 17.88A9.6 9.6 0 1 0 54 36.12L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" :fill="'url(#g-'+uid+'-sky)'"/>
          <g :clip-path="'url(#c-'+uid+'-2)'">
            <path d="M0 0H54L0 54Z" fill="#fff" opacity="0.2"/>
            <path d="M0 47H54V54H0Z" fill="#000" opacity="0.05"/>
          </g>
          <path d="M10 0L22.8 0A7 7 0 1 1 31.2 0L44 0A10 10 0 0 1 54 10L54 17.88A9.6 9.6 0 1 0 54 36.12L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 10A10 10 0 0 1 10 0Z" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
        </g>
      </g>
      <g transform="translate(137.3 66.6)">
        <g class="mkt-snap">
          <path d="M10 0L17.88 0A9.6 9.6 0 1 0 36.12 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 31.2A7 7 0 1 1 0 22.8L0 10A10 10 0 0 1 10 0Z" transform="translate(0 4.5)" fill="#B96A06"/>
          <path d="M10 0L17.88 0A9.6 9.6 0 1 0 36.12 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 31.2A7 7 0 1 1 0 22.8L0 10A10 10 0 0 1 10 0Z" :fill="'url(#g-'+uid+'-amber)'"/>
          <g :clip-path="'url(#c-'+uid+'-3)'">
            <path d="M0 0H54L0 54Z" fill="#fff" opacity="0.2"/>
            <path d="M0 47H54V54H0Z" fill="#000" opacity="0.05"/>
          </g>
          <path d="M10 0L17.88 0A9.6 9.6 0 1 0 36.12 0L44 0A10 10 0 0 1 54 10L54 44A10 10 0 0 1 44 54L10 54A10 10 0 0 1 0 44L0 31.2A7 7 0 1 1 0 22.8L0 10A10 10 0 0 1 10 0Z" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
        </g>
      </g>
      <g transform="translate(222 26)">
        <path class="mkt-twinkle mkt-tw-a" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#FFB627"/>
      </g>
      <g transform="translate(52 40) scale(0.8)">
        <path class="mkt-twinkle mkt-tw-b" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#8E6FF7"/>
      </g>
      <g transform="translate(228 100) scale(0.62)">
        <path class="mkt-twinkle mkt-tw-c" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#26C8B2"/>
      </g>
      <circle class="mkt-dot" cx="48" cy="96" r="2.4" fill="#3DA9F6"/>
      <circle class="mkt-dot mkt-dot-b" cx="238" cy="62" r="2" fill="#8E6FF7"/>
    </svg>
    <svg v-else-if="kind==='skill'" class="mkt-art-svg" viewBox="0 0 272 144" aria-hidden="true">
      <ellipse cx="136" cy="134" rx="62" ry="5.5" fill="#000" opacity="0.1"/>
      <g class="mkt-fan mkt-fan-l" style="--a: -22deg; transform-origin: 136px 136px; transform-box: view-box;">
        <g>
          <rect x="97" y="28" width="78" height="100" rx="14" class="mkt-card-face"/>
          <circle cx="118" cy="49" r="12.5" fill="#FFB627"/>
          <circle cx="118" cy="49" r="12.5" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
          <path d="M111.6 43.8c2.1-1 4.1-1 6.4.4 2.3-1.4 4.3-1.4 6.4-.4v10.2c-2.1-1-4.1-1-6.4.4-2.3-1.4-4.3-1.4-6.4-.4z" fill="#fff"/>
          <rect x="111" y="72" width="40" height="6" rx="3" class="mkt-card-line"/>
          <rect x="111" y="84" width="30" height="5" rx="2.5" class="mkt-card-line is-soft"/>
          <rect x="111" y="96" width="24" height="5" rx="2.5" class="mkt-card-line is-soft"/>
        </g>
      </g>
      <g class="mkt-fan mkt-fan-r" style="--a: 22deg; transform-origin: 136px 136px; transform-box: view-box;">
        <g>
          <rect x="97" y="28" width="78" height="100" rx="14" class="mkt-card-face"/>
          <circle cx="154" cy="49" r="12.5" fill="#3DA9F6"/>
          <circle cx="154" cy="49" r="12.5" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
          <path d="M154 41.8a5.2 5.2 0 0 1 3 9.5c-.4.3-.7.8-.7 1.3v.9h-4.6v-.9c0-.5-.3-1-.7-1.3a5.2 5.2 0 0 1 3-9.5Z" fill="#fff"/>
          <path d="M152 55.4h4" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>
          <rect x="121" y="72" width="40" height="6" rx="3" class="mkt-card-line"/>
          <rect x="131" y="84" width="30" height="5" rx="2.5" class="mkt-card-line is-soft"/>
          <rect x="137" y="96" width="24" height="5" rx="2.5" class="mkt-card-line is-soft"/>
        </g>
      </g>
      <g class="mkt-fan-front">
        <g>
          <rect x="97" y="28" width="78" height="100" rx="14" class="mkt-card-face"/>
          <circle cx="136" cy="59" r="17" fill="#3CC96E"/>
          <circle cx="136" cy="59" r="17" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
          <path d="M138.4 47.5l-9 12.6h5.8l-1.5 8.6 9.4-12.9h-5.8l1.1-8.3Z" fill="#fff"/>
          <rect x="111" y="86" width="50" height="6" rx="3" class="mkt-card-line"/>
          <rect x="111" y="98" width="38" height="5" rx="2.5" class="mkt-card-line is-soft"/>
          <rect x="122" y="108" width="28" height="14" rx="7" fill="#3CC96E"/>
          <circle cx="143" cy="115" r="5.2" fill="#fff"/>
        </g>
      </g>
      <g transform="translate(224 28)">
        <path class="mkt-twinkle mkt-tw-a" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#3CC96E"/>
      </g>
      <g transform="translate(48 30) scale(0.8)">
        <path class="mkt-twinkle mkt-tw-b" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#FFB627"/>
      </g>
      <g transform="translate(236 100) scale(0.6)">
        <path class="mkt-twinkle mkt-tw-c" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#3DA9F6"/>
      </g>
      <circle class="mkt-dot" cx="40" cy="100" r="2.4" fill="#3CC96E"/>
      <circle class="mkt-dot mkt-dot-b" cx="246" cy="66" r="2" fill="#FFB627"/>
    </svg>
    <svg v-else class="mkt-art-svg" viewBox="0 0 272 144" aria-hidden="true">
      <defs>
        <linearGradient :id="'b-'+uid+''" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#6BE8D5"/>
          <stop offset="1" stop-color="#12A092"/>
        </linearGradient>
        <linearGradient :id="'m-'+uid+''" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#F4F6F9"/>
          <stop offset="1" stop-color="#B9C3CF"/>
        </linearGradient>
      </defs>
      <ellipse cx="136" cy="124" rx="78" ry="6" fill="#000" opacity="0.1"/>
      <path d="M232 76c18 0 20-22 40-22" fill="none" stroke="#0B746A" stroke-width="9" stroke-linecap="round"/>
      <path d="M232 76c18 0 20-22 40-22" fill="none" stroke="#fff" stroke-opacity="0.28" stroke-width="2.4" stroke-linecap="round" transform="translate(0 -2)"/>
      <g>
        <rect x="150" y="44" width="86" height="68" rx="17" fill="#0B746A"/>
        <rect x="150" y="40" width="86" height="68" rx="17" class="mkt-socket-face"/>
        <rect x="157" y="47" width="72" height="54" rx="11" class="mkt-socket-inset"/>
        <rect x="150" y="56" width="14" height="12" rx="4" fill="#2C3947"/>
        <rect x="150" y="80" width="14" height="12" rx="4" fill="#2C3947"/>
        <circle class="mkt-led" cx="212" cy="74" r="4.6"/>
        <circle cx="172" cy="52" r="1.8" class="mkt-screw"/>
        <circle cx="224" cy="96" r="1.8" class="mkt-screw"/>
      </g>
      <g class="mkt-plug">
        <path d="M84 74c-22 0-24 24-46 24S18 80 0 80" fill="none" stroke="#0B746A" stroke-width="9" stroke-linecap="round"/>
        <path d="M84 74c-22 0-24 24-46 24S18 80 0 80" fill="none" stroke="#fff" stroke-opacity="0.28" stroke-width="2.4" stroke-linecap="round" transform="translate(0 -2)"/>
        <rect x="138" y="58" width="22" height="8" rx="4" :fill="'url(#m-'+uid+')'"/>
        <rect x="138" y="82" width="22" height="8" rx="4" :fill="'url(#m-'+uid+')'"/>
        <rect x="80" y="54" width="62" height="44" rx="14" fill="#0B746A"/>
        <rect x="80" y="50" width="62" height="44" rx="14" :fill="'url(#b-'+uid+')'"/>
        <path d="M86 62a8 8 0 0 1 8-8h22" fill="none" stroke="#fff" stroke-opacity="0.5" stroke-width="2.4" stroke-linecap="round"/>
        <rect x="94" y="66" width="30" height="5" rx="2.5" fill="#fff" opacity="0.28"/>
        <rect x="94" y="76" width="20" height="5" rx="2.5" fill="#fff" opacity="0.18"/>
      </g>
      <g transform="translate(147 30)">
        <path class="mkt-zap" d="M2.4-15 -6 -1.5h5.2L-2.4 11 8.2-4.6H2.6l2.4-10.4Z" fill="#FFB627" stroke="#E48A0B" stroke-width="0.8" stroke-linejoin="round"/>
      </g>
      <g transform="translate(110 22) scale(0.7)">
        <path class="mkt-twinkle mkt-tw-a" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#26C8B2"/>
      </g>
      <g transform="translate(252 106) scale(0.7)">
        <path class="mkt-twinkle mkt-tw-b" d="M0-7C1-2 2-1 7 0 2 1 1 2 0 7-1 2-2 1-7 0-2-1-1-2 0-7Z" fill="#3DA9F6"/>
      </g>
      <circle class="mkt-dot" cx="40" cy="40" r="2.4" fill="#26C8B2"/>
      <circle class="mkt-dot mkt-dot-b" cx="200" cy="126" r="2" fill="#FFB627"/>
    </svg>
  </div>
</template>
