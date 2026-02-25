# 수면 부채 기반 하이브리드 코치 설계 및 근거 정리 (Telegram/NanoClaw)

작성일: 2026-02-25  
목적: `자유 대화 + 구조화 체크인` 하이브리드 코치가 **개인 최소 수면량**과 **수면 부채(sleep debt)**를 추정/관리할 수 있도록, 근거와 제품 설계를 한 문서에 통합한다.

---

## 1) Executive Summary

1. 수면은 `시간`만 보면 안 된다. 최소한 `수면시간 + 낮 기능(졸림/집중) + 규칙성`을 같이 봐야 한다.
2. 수면 부채는 “하루 덜 잔 시간의 단순 합”으로 끝나지 않는다. 연속 부족 시 수행능력 저하가 누적되고, 주관적 피곤함이 이를 과소평가할 수 있다.
3. “주중 부족 + 주말 몰아자기”는 일부 회복은 되지만, 대사 리스크를 완전히 상쇄하지 못한다는 실험 근거가 있다.
4. 코치는 고정 문구 반복형이 아니라, `슬롯 추출 기반 적응형 질문`으로 설계해야 실사용 순응도와 데이터 완성도가 올라간다.
5. 현재 사용자 조건(기상 07:35 고정, 12:00~12:50 커피냅, 8h+ 수면 시 개운함 체감)은 충분히 모델링 가능하다.

---

## 2) 우리가 답해야 하는 핵심 질문

1. 오늘 수면은 “충분했는가?”
2. 부족했다면 부채가 얼마나 쌓였는가?
3. 부채는 얼마나 빠르게 악화되는가(인플레이션)?
4. 오늘 저녁 행동(운동/식사/카페인/빛)이 내일 부채를 키우는가 줄이는가?
5. 이 정보를 반복 수집해 개인 최소 수면량(예: 8.1h)을 어디까지 좁혀낼 수 있는가?

---

## 3) 근거 요약: Sleep Debt는 어떻게 누적되는가

## 3.1 누적성과 비선형성

- 고전 실험에서 14일 연속 수면 제한(4h/6h TIB)은 인지 수행 저하를 누적시켰고, 주관적 졸림은 상대적으로 둔감했다.  
  -> “나는 버틸 만하다”는 체감이 실제 성능 저하를 가릴 수 있다.
- 7일 제한 + 3일 회복 설계에서도 일부 지표는 완전 복구되지 않았다.
- 더 최근 연구에서도 다회 recovery night 이후에도 잔여 결손(residual deficits)이 남을 수 있음을 보고했다.

## 3.2 주말 보충수면의 한계

- 반복적인 “평일 부족 + 주말 보충” 조건에서 체중 증가/인슐린 감수성 저하를 막지 못한 실험 보고가 있다.
- 제품 관점: 코치는 “주말에 몰아서 자면 괜찮다”를 기본 가정으로 두면 안 된다.

## 3.3 규칙성의 독립 효과

- 대규모 UK Biobank 분석에서 수면 규칙성 저하는 MACE(심혈관 주요 사건) 위험과 연관되었다.
- 같은 권장 수면시간을 채워도, 불규칙성이 큰 그룹은 위험이 남았다.
- 제품 관점: `총수면시간` 지표 하나만으로 “충분” 판정하면 오판 가능성이 높다.

---

## 4) “충분한 수면” 판정 프레임 (챗봇용)

## 4.1 3축 판정

1. `양(Quantity)`: 실제 총수면시간(TST) vs 개인 목표수면시간(Target).
2. `기능(Function)`: 낮 졸림(KSS), 의도치 않은 졸음, 집중도, 필요 시 PVT.
3. `규칙성(Regularity)`: 취침/기상 시각 변동, midpoint 변동.

## 4.2 실무 판정

- `Sufficient`:
  - TST >= Target
  - 낮 KSS 양호(예: <=5)
  - 의도치 않은 졸음 없음
  - 규칙성 허용범위 내(예: 기상 시각 변동 ±30~45분)
- `Borderline`:
  - 시간은 충족했지만 기능/규칙성 중 1개 이상 악화
- `Insufficient`:
  - TST 미달 + 기능저하 반복 또는 강한 저녁 리스크 동반

---

## 5) 수면 부채 인플레이션 모델 (제품용 제안)

아래는 임상 진단이 아니라, 코치 의사결정을 위한 운영 모델이다.

```text
target_sleep_h = personalized_target (초기 8.0h, 이후 적응)
daily_debt_h = max(0, target_sleep_h - actual_sleep_h)

short_night = 1 if actual_sleep_h < (target_sleep_h - 0.75) else 0
consecutive_short = 연속 short_night 일수

inflation_factor = 1.0 + 0.15 * max(0, consecutive_short - 1)
effective_daily_debt = daily_debt_h * inflation_factor

regularity_penalty_h =
  0.25 if wake_time_shift > 60min else
  0.10 if wake_time_shift > 30min else
  0

function_penalty_h =
  0.25 if KSS_afternoon >= 7 else
  0.10 if KSS_afternoon == 6 else
  0

net_daily_debt = effective_daily_debt + regularity_penalty_h + function_penalty_h
rolling_debt_7d = sum(last 7 days net_daily_debt)
```

설명:
- `daily_debt`는 선형이지만, `inflation_factor`로 연속 부족의 누적 리스크를 반영한다.
- `regularity_penalty`를 별도로 둬서 “시간은 채웠지만 불규칙한 케이스”를 잡는다.
- `function_penalty`는 주관적/기능적 악화를 debt 계산에 반영한다.

주의:
- 숫자는 초기 운영값이며, 4~6주 실제 데이터로 보정해야 한다.

---

## 6) 사용자 조건 반영 설계

## 6.1 고정 조건

- 기상 시각: `07:35` 고정
- 주관적 체감: `8시간 이상`에서 개운함 증가
- 낮 전략: `12:00~12:50` 커피냅(표준보다 긴 nap)

## 6.2 긴 커피냅(50분) 운영 원칙

연구 다수는 짧은 nap(대개 10~30분)에서 실용성을 많이 보고했지만, 사용자 선호가 50분인 경우 다음을 필수 추적한다.

1. `nap 후 30~60분 수면관성` 유무(멍함, 반응 저하)
2. `당일 밤 수면잠복기(SOL)` 증가 여부
3. `야간 각성(WASO)` 증가 여부
4. `다음날 개운함` 순증 효과

실행 규칙:
- 50분을 유지하되, 7일 이동평균에서
  - SOL +15분 이상 악화 또는
  - WASO 증가 + KSS 개선 없음
  -> nap 길이/시각 재조정 실험을 제안

---

## 7) 수집 변수(최소 필수)와 체크인 타임라인

## 7.1 아침(07:40 자동)

필수 슬롯:
- 취침 시각
- 기상 시각
- 총수면시간(자기보고 + 가능하면 웨어러블)
- 야간 각성 횟수
- 아침 개운함(0~10)

## 7.2 점심 nap 전/후

- 11:55:
  - 카페인 섭취량(mg), 마지막 섭취 시각
  - 오늘 nap 계획
- 12:50:
  - 실제 nap 길이
  - nap 직후 멍함(0~10)
  - nap 후 집중도(0~10)

## 7.3 취침 전(사용자 시작형)

사용자가 먼저 톡하면 코치가 누락 슬롯만 질문:
- 마지막 운동 시각, 강도(RPE 1~10)
- 마지막 식사 시각, 식사량/자극성
- 마지막 카페인 시각/총량
- 알코올 여부
- 현재 졸림(KSS 1~9)

---

## 8) 하이브리드 대화 설계 (고정 문구 반복 방지)

## 8.1 3개 모드

1. `Free Chat`: openclaw처럼 자유 대화
2. `Check-in`: 시간 트리거형 최소 질문
3. `Slot Repair`: 자유 발화에서 자동 추출 후 누락만 1~2문항 재질문

## 8.2 질문 정책

- 같은 슬롯 재질문 금지(당일 기준)
- 이미 제공된 값은 확인만
- 질문 우선순위는 `건강 영향도 x 누락도`
- 대화 피로 방지: 세션당 최대 3문항, 리마인더 1회

## 8.3 예시

사용자:
`오늘 운동 9시 40분에 끝났고 저녁 늦게 먹었어`

슬롯 추출 결과:
- exercise_end=21:40
- meal_late=true
- missing: caffeine_last_time, KSS_now

코치 후속:
`좋아요. 오늘 마지막 카페인 시각만 알려주세요. 그리고 지금 졸림은 1~9 중 몇인가요?`

---

## 9) 저녁 리스크 스코어 (초기 규칙)

```text
risk_score = 0
if caffeine_within_8h_of_bed: risk_score += 2
if vigorous_exercise_within_2h_of_bed: risk_score += 2
if heavy_meal_within_3h_of_bed: risk_score += 2
if bright_light_exposure_within_2h: risk_score += 1
if alcohol_evening: risk_score += 1

if risk_score >= 5: "High"
elif risk_score >= 3: "Moderate"
else: "Low"
```

출력 규칙:
- `High`: 한 줄 처방 + 내일 debt 경고
- `Moderate`: 취침 전 행동 1~2개 조정
- `Low`: 현재 루틴 유지

---

## 10) 개인 최소 수면량 추정 프로토콜 (N-of-1)

## 10.1 단계

1. `안정화 1~2주`: 기상 고정(07:35), 생활 교란 최소화
2. `부채 청산 1~2주`: 충분 수면 확보
3. `미세 감산 2주`: 3일 단위로 수면기회 15분씩 감소
4. `재확인 1주`: 후보 수면량 고정

## 10.2 종료 기준

- 후보보다 더 줄였을 때
  - 낮 KSS 악화 반복
  - 의도치 않은 졸음
  - 개운함 악화
  -> 직전 단계를 개인 최소량 후보로 채택

---

## 11) 모델 한계와 안전 가드레일

1. 본 모델은 의료 진단이 아니다.
2. 코골이/무호흡 의심, 심한 주간졸림, 우울/불안 악화 시 전문 진료 우선.
3. 웨어러블 수면스코어는 보조지표이며, 판정은 증상/기능 지표와 함께 해야 한다.
4. 긴 낮잠 관련 관찰연구 해석 시 `역인과(기저질환 때문에 낮잠 증가)` 가능성을 항상 고려한다.

---

## 12) 레퍼런스 품질 계층 (문서 운영 원칙)

- Tier A (우선): 가이드라인, RCT, 메타분석, 대규모 전향 코호트
- Tier B: 학회/공공기관 해설, 보조 리뷰
- Tier C (보조/제외 후보): 상업 블로그, 뉴스 재가공

운영 원칙:
- 챗봇 정책 로직은 Tier A/B만 사용
- 기존 reference 문서의 Tier C 인용은 점진적으로 교체

---

## 13) References (Korean + English)

## Korean / Korea-context

1. Korean insomnia CPG (2020): https://pubmed.ncbi.nlm.nih.gov/33198436/  
2. Korean KSS validation (2024): https://pubmed.ncbi.nlm.nih.gov/39227333/  
3. Korean ESS validation (2011): https://pubmed.ncbi.nlm.nih.gov/20358406/  
4. Korean adult sleep duration & mortality (KNHANES cohort): https://pubmed.ncbi.nlm.nih.gov/33115463/  

## Core international evidence

1. AASM/SRS adult sleep recommendation (7h+): https://pubmed.ncbi.nlm.nih.gov/25979105/  
2. AASM advisory text (7h+): https://aasm.org/advocacy/position-statements/adult-sleep-duration-health-advisory/  
3. Chronic sleep restriction dose-response (Van Dongen 2003): https://pubmed.ncbi.nlm.nih.gov/12683469/  
4. Restriction + recovery pattern (Belenky 2003): https://pubmed.ncbi.nlm.nih.gov/12603781/  
5. Residual deficits after multiple recovery nights (Yamazaki 2021): https://pubmed.ncbi.nlm.nih.gov/33274389/  
6. Weekend catch-up limits (Current Biology 2019): https://www.sciencedirect.com/science/article/pii/S0960982219300983  
7. Sleep regularity & MACE (72,269 adults): https://pubmed.ncbi.nlm.nih.gov/39603689/  
8. Sleep regularity > duration for mortality signal: https://www.ukbiobank.ac.uk/publications/sleep-regularity-is-a-stronger-predictor-of-mortality-risk-than-sleep-duration-a-prospective-cohort-study/  
9. Night light and CVD incidence (JAMA Netw Open 2025): https://jamanetwork.com/journals/jamanetworkopen/article-abstract/2840489  

## Caffeine / Nap / Daytime function

1. Caffeine timing (0/3/6h pre-bed): https://pubmed.ncbi.nlm.nih.gov/24235903/  
2. Dose+timing crossover trial (100mg vs 400mg, 2025): https://pubmed.ncbi.nlm.nih.gov/39377163/  
3. Caffeine safety (EFSA): https://www.efsa.europa.eu/en/efsajournal/pub/4102  
4. Caffeine + short nap (driver sleepiness): https://pubmed.ncbi.nlm.nih.gov/9401427/  
5. NIOSH sleep inertia guidance: https://www.cdc.gov/niosh/work-hour-training-for-nurses/longhours/mod7/03.html  
6. KSS validity vs EEG/performance: https://pubmed.ncbi.nlm.nih.gov/16679057/  
7. ESS interpretation overview: https://www.sleepfoundation.org/sleep-studies/epworth-sleepiness-scale  

## Light / Exercise / Sleep diary instrumentation

1. Pre-bed light RCT (2025): https://pubmed.ncbi.nlm.nih.gov/41243216/  
2. Light therapy meta-analysis (2023): https://pubmed.ncbi.nlm.nih.gov/37002704/  
3. Light therapy meta-analysis update (2024): https://pubmed.ncbi.nlm.nih.gov/39733392/  
4. Evening exercise meta-analysis (2019): https://pubmed.ncbi.nlm.nih.gov/30374942/  
5. Exercise and insomnia meta-analysis (2021): https://pubmed.ncbi.nlm.nih.gov/34163383/  
6. Consensus Sleep Diary (2012): https://academic.oup.com/sleep/article-abstract/35/2/287/2558899  
7. NHLBI Sleep Diary resource: https://www.nhlbi.nih.gov/resources/sleep-diary  

---

## 14) 구현 메모 (NanoClaw 코치에게 주는 최소 지시문)

1. 자유 대화를 유지하되, 수면 판단에 필요한 슬롯이 비면 누락만 묻는다.
2. 같은 슬롯을 당일 2회 이상 반복 질문하지 않는다.
3. 충분성 판정은 `시간 + 기능 + 규칙성` 3축으로 한다.
4. 수면 부채는 연속 부족에 대해 inflation factor를 적용한다.
5. 주말 보충수면을 debt 완전 상환으로 처리하지 않는다.
6. 사용자 고정 조건(07:35 기상, 50분 커피냅)을 기본값으로 시작한다.

