/**
 * 中继自己写进通知的那几句话。它们和消息一起加密，服务端没法替你翻译，所以按配置里的 language 选。
 * 心跳报失败时附的那句说明（stuck）也按它写：服务端把它原样放进「报告失败」的正文。
 * 回给发送方的提示（warnings、错误原因）、日志和 /healthz 和服务端一样用中文
 */
const TEXT = {
  "zh-Hans": {
    title: (n) => `中继补发了 ${n} 条`,
    lead: "官方服务连不上的这段时间，中继替你存着；超出排队上限的并成了这一条。",
    more: (n) => `……另有 ${n} 条`,
    superseded: (n) => `另有 ${n} 条被同一件事后来的状态取代，只发了最新的`,
    retracted: "（撤回）",
    untitled: "（无标题）",
    stuck: (n, minutes, error) => `中继排着 ${n} 条还没发出去，最早的一条是 ${minutes} 分钟前收到的：${error}`,
    unreachable: "官方服务连不上",
  },
  "zh-Hant": {
    title: (n) => `中繼補發了 ${n} 則`,
    lead: "官方服務連不上的這段時間，中繼替你存著；超出排隊上限的併成了這一則。",
    more: (n) => `……另有 ${n} 則`,
    superseded: (n) => `另有 ${n} 則被同一件事後來的狀態取代，只發了最新的`,
    retracted: "（撤回）",
    untitled: "（無標題）",
    stuck: (n, minutes, error) => `中繼排著 ${n} 則還沒發出去，最早的一則是 ${minutes} 分鐘前收到的：${error}`,
    unreachable: "官方服務連不上",
  },
  en: {
    title: (n) => (n === 1 ? "Relay caught up 1 message" : `Relay caught up ${n} messages`),
    lead: "The relay held these while the Pigeon service was unreachable. Those over its queue limit were merged into this one.",
    more: (n) => `…and ${n} more`,
    superseded: (n) => (n === 1 ? "1 more was replaced by a later state of the same event; only the latest was sent" : `${n} more were replaced by a later state of the same event; only the latest was sent`),
    retracted: "(retracted)",
    untitled: "(no title)",
    stuck: (n, minutes, error) =>
      `The relay has ${n === 1 ? "1 message" : `${n} messages`} queued and not yet sent; the oldest arrived ${minutes === 1 ? "1 minute" : `${minutes} minutes`} ago: ${error}`,
    unreachable: "the Pigeon service is unreachable",
  },
  ja: {
    title: (n) => `リレーが ${n} 件をまとめて再送しました`,
    lead: "Pigeon のサービスに接続できない間、リレーが保管していました。キューの上限を超えた分をこの 1 件にまとめています。",
    more: (n) => `…ほか ${n} 件`,
    superseded: (n) => `ほか ${n} 件は同じ出来事の新しい状態に置き換えられ、最新のものだけを送りました`,
    retracted: "（取り消し）",
    untitled: "（タイトルなし）",
    stuck: (n, minutes, error) => `リレーに未送信のメッセージが ${n} 件たまっています。最も古いものは ${minutes} 分前に受信しました：${error}`,
    unreachable: "Pigeon のサービスに接続できません",
  },
  it: {
    title: (n) => (n === 1 ? "Il relay ha reinviato 1 messaggio" : `Il relay ha reinviato ${n} messaggi`),
    lead: "Il relay li ha conservati mentre il servizio Pigeon non era raggiungibile. Quelli oltre il limite della coda sono stati riuniti in questa notifica.",
    more: (n) => `…e altri ${n}`,
    superseded: (n) => (n === 1
      ? "Un altro è stato sostituito da uno stato più recente dello stesso evento: è stato inviato solo l’ultimo"
      : `Altri ${n} sono stati sostituiti da uno stato più recente dello stesso evento: è stato inviato solo l’ultimo`),
    retracted: "(ritirato)",
    untitled: "(senza titolo)",
    stuck: (n, minutes, error) =>
      `Il relay ha ${n === 1 ? "1 messaggio" : `${n} messaggi`} in coda non ancora ${n === 1 ? "inviato" : "inviati"}; il più vecchio è arrivato ${minutes === 1 ? "1 minuto" : `${minutes} minuti`} fa: ${error}`,
    unreachable: "il servizio Pigeon non è raggiungibile",
  },
  tr: {
    title: (n) => `Röle ${n} mesajı yeniden gönderdi`,
    lead: "Pigeon hizmetine ulaşılamadığı sırada röle bu mesajları sakladı. Kuyruk sınırını aşanlar bu bildirimde birleştirildi.",
    more: (n) => `…ve ${n} mesaj daha`,
    superseded: (n) => `${n} mesaj daha aynı olayın sonraki bir durumuyla değiştirildi; yalnızca en sonuncusu gönderildi`,
    retracted: "(geri çekildi)",
    untitled: "(başlıksız)",
    stuck: (n, minutes, error) => `Rölede henüz gönderilmemiş ${n} mesaj kuyrukta bekliyor; en eskisi ${minutes} dakika önce alındı: ${error}`,
    unreachable: "Pigeon hizmetine ulaşılamıyor",
  },
  ko: {
    title: (n) => `릴레이가 메시지 ${n}개를 재전송했어요`,
    lead: "Pigeon 서비스에 연결할 수 없는 동안 릴레이가 보관했어요. 대기열 한도를 넘은 메시지는 이 알림 하나로 합쳤어요.",
    more: (n) => `…외 ${n}개`,
    superseded: (n) => `${n}개는 같은 이벤트의 이후 상태로 대체되어 최신 상태만 보냈어요`,
    retracted: "(회수됨)",
    untitled: "(제목 없음)",
    stuck: (n, minutes, error) => `릴레이에 아직 보내지 못한 메시지 ${n}개가 대기 중이에요. 가장 오래된 메시지는 ${minutes}분 전에 받았어요: ${error}`,
    unreachable: "Pigeon 서비스에 연결할 수 없음",
  },
};

export function textFor(language) {
  return TEXT[language] ?? TEXT["zh-Hans"];
}

const pad = (n) => String(n).padStart(2, "0");

/** 汇总正文里的时刻：月-日 时:分，按这台机器的时区（Docker 里记得设 TZ） */
export function clock(millis) {
  const d = new Date(millis);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
