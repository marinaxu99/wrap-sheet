// "Location / site of services": city names taken from the matched shoot days, else from receipt addresses.
const CITIES = {
  서울: 'Seoul', 부산: 'Busan', 대구: 'Daegu', 인천: 'Incheon', 광주: 'Gwangju', 대전: 'Daejeon', 울산: 'Ulsan', 세종: 'Sejong',
  수원: 'Suwon', 성남: 'Seongnam', 고양: 'Goyang', 용인: 'Yongin', 부천: 'Bucheon', 안산: 'Ansan', 안양: 'Anyang', 남양주: 'Namyangju',
  화성: 'Hwaseong', 평택: 'Pyeongtaek', 의정부: 'Uijeongbu', 시흥: 'Siheung', 파주: 'Paju', 김포: 'Gimpo', 광명: 'Gwangmyeong', 군포: 'Gunpo',
  이천: 'Icheon', 오산: 'Osan', 하남: 'Hanam', 양주: 'Yangju', 구리: 'Guri', 안성: 'Anseong', 포천: 'Pocheon', 의왕: 'Uiwang', 여주: 'Yeoju',
  동두천: 'Dongducheon', 과천: 'Gwacheon', 가평: 'Gapyeong', 양평: 'Yangpyeong', 연천: 'Yeoncheon',
  춘천: 'Chuncheon', 원주: 'Wonju', 강릉: 'Gangneung', 동해: 'Donghae', 태백: 'Taebaek', 속초: 'Sokcho', 삼척: 'Samcheok', 홍천: 'Hongcheon', 평창: 'Pyeongchang', 양양: 'Yangyang',
  청주: 'Cheongju', 충주: 'Chungju', 제천: 'Jecheon', 음성: 'Eumseong', 진천: 'Jincheon', 천안: 'Cheonan', 아산: 'Asan', 공주: 'Gongju', 보령: 'Boryeong',
  서산: 'Seosan', 논산: 'Nonsan', 계룡: 'Gyeryong', 당진: 'Dangjin', 태안: 'Taean', 전주: 'Jeonju', 군산: 'Gunsan', 익산: 'Iksan', 목포: 'Mokpo', 여수: 'Yeosu', 순천: 'Suncheon',
  포항: 'Pohang', 경주: 'Gyeongju', 김천: 'Gimcheon', 안동: 'Andong', 구미: 'Gumi', 창원: 'Changwon', 진주: 'Jinju', 통영: 'Tongyeong', 김해: 'Gimhae', 밀양: 'Miryang', 거제: 'Geoje', 양산: 'Yangsan',
  제주: 'Jeju', 서귀포: 'Seogwipo',
  마포: 'Seoul', 강남: 'Seoul', 서초: 'Seoul', 송파: 'Seoul', 용산: 'Seoul', 성수: 'Seoul', 종로: 'Seoul', 은평: 'Seoul', 영등포: 'Seoul', 강서: 'Seoul', 상암: 'Seoul'
};
const PROVINCE = /^(경기|강원|충청|충북|충남|전라|전북|전남|경상|경북|경남)(특별자치)?(남|북)?도?$/;

export function cityOf(text) {
  for (const raw of String(text || '').split(/[\s,()·\/]+/)) {
    if (!raw || PROVINCE.test(raw)) continue;
    const word = raw.replace(/(특별자치시|특별자치도|특별시|광역시)$/, '');
    const hit = CITIES[word] || CITIES[word.replace(/(시|군|구|동)$/, '')];
    if (hit) return hit;
  }
  return '';
}

export function sitesOfService(expenses, events, returnLabel = 'return') {
  const billed = [...expenses].filter(r => r.status !== 'excluded').sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const join = list => [...new Set(list.filter(Boolean))].join(' / ');
  const fromShoots = billed.map(r => {
    if (!r.shootDay) return '';
    const title = r.shootDay.endsWith(` ${returnLabel}`) ? r.shootDay.slice(0, -returnLabel.length - 1) : r.shootDay;
    const ev = events.find(x => x.title === title);
    // The part after "·" names the place; the part before it is the project and shoot number.
    return cityOf(ev?.location) || cityOf(title.includes('·') ? title.slice(title.indexOf('·') + 1) : title);
  });
  return join(fromShoots) || join(billed.filter(r => r.source !== 'hipass').map(r => cityOf(r.location)));
}
