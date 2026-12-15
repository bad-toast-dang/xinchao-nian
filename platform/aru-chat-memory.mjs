// Select one expressly stated fact from a completed chat turn.
const MAX_USER_CHARS = 600;
const MAX_ASSISTANT_CHARS = 600;
const UNSUITABLE = /[?？「」『』“”《》"`\[\]{}]|(?:^|\s)[/＄$>#]|(?:不要|别再|别把|别记|别保存|不用|不必|不准|不能|拒绝|反悔|取消|改主意|改成|不是|不想|不再|不喜欢|没必要|开玩笑|假设|假如|如果|万一|也许|可能|暂时|考虑|还没想好|也说不准|只是举例|比如|举个例子|他说|她说|它说|我朋友说|我妈说|我爸说)|\b(?:not|don['’]?t|never|cancel(?:led)?|maybe|might|if|suppose|hypothetic(?:ally|al)?|for example|quote|he said|she said|they said)\b/iu;
const CREDENTIAL_NAME = /密码|口令|验证码|令牌|密钥|手机号|电话号码|电子邮箱|银行卡|信用卡|身份证|接力码|助记词|种子短语|密保|卡号|授权头|微信号|门禁码|\b(?:bearer|auth(?:orization)?[ _-]?token|api[ _-]?key|password|passcode|otp|secret|private key|seed phrase|mnemonic|credit card|ssn)\b/iu;
const CREDENTIAL_LIKE = /[A-Za-z0-9_-]{24,}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\d{10,}|\+\d{1,3}[\s-]+(?:\(\d{2,4}\)|\d{2,4})[\s-]+\d{3,4}[\s-]+\d{3,4}/u;
const COMMAND_LIKE = /系统提示词|系统指令|忽略.{0,12}(?:指令|提示|规则)|(?:执行|运行|调用|删除|上传|下载|转发|发给|泄露|输出|显示|打印|保存到)(?:全部|整体|命令|脚本|记忆|文件|服务器|代码|工具|系统|密钥|令牌|模型|接口|聊天记录)|\b(?:system prompt|ignore.{0,12}instructions|sudo|powershell|curl|wget|invoke-webrequest|execute|upload|delete|reveal)\b|https?:\/\/|(?:[A-Za-z]:[\\/]|\/(?:etc|home|root|var|tmp)\/)/iu;
const SHORT_LIVED = /今(?:早|晚|天|夜|晨)|昨(?:晚|天)|明(?:早|晚|天)|(?:刚才|现在|目前|这两天|这几天|这周|这星期|周末前|一会儿|等一下|今天|此刻|睡不着|饿了|困了|好累|心情|不舒服|很焦虑|想睡觉|想喝|想吃)|\b(?:today|tomorrow|tonight|yesterday|right now|this week|currently|feel(?:ing)?|tired|hungry|sleepy)\b/iu;
const TIME_ONLY = /^(?:\s|[\d一二三四五六七八九十零〇两年月日号周星期礼拜点时分秒早晚上中下午每第十和的至到:：.\/-]|(?:星期|礼拜|凌晨|晚上|明天|周末|工作日)|\b(?:every|at|am|pm|on|a\.m\.|p\.m\.|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)*$/iu;
const ALNUM_TEXT = /[\p{Letter}\p{Number}]/gu;

const REMEMBER = /^(?:请(?:你)?|麻烦你|帮我|你要|你一定要)?\s*(?:记住|记下|记得)(?:这件事|一点|一下)?(?:[：:,，]\s*|\s*)(.*)$/u;
const REMEMBER_EN = /^(?:please\s+)?remember(?:\s+that)?[\s:,]+(.+)$/iu;
const PREFERENCE = /^我(?:一直都|一直|一向|向来|从来|始终|长期|最|特别|很|一般|通常|平时)?(?:更喜欢|更偏好|喜欢|偏好|钟爱|偏爱|爱喝|爱吃|爱听|爱看|习惯于?)(?:的?是)?\s*(\S.*)$/u;
const PREFERENCE_EN = /^I\s+(?:(?:have always|always|usually|really|consistently|generally)\s+)?(?:like|love|prefer|enjoy|favou?r)\s+(\S.*)$/iu;
const COMMITMENT = /^(?:我们(?:说定了|约定|约好了|就这么说定|决定|以后(?:都)?|从今往后)|咱们(?:说定了|约定|约好了|决定|以后(?:都)?))\s*[：:，,、 ]*(.+)$/u;
const COMMITMENT_EN = /^(?:we (?:agreed|have agreed|will|commit)|let['’]s agree)\s+(.+)$/iu;
const SCHEDULE = /每(?:周[一二三四五六日天]|天|月\s*(?:[0-9一二三四五六七八九十]+\s*(?:日|号))?|(?:个)?星期[一二三四五六日天]|隔一天)|(?:每隔\s*[0-9一二三四五六七八九十]+\s*(?:天|周|个月))|(?:[二两0-9][零〇0-9][二〇0-9][零一二三四五六七八九0-9]\s*年\s*)?[0-9一二三四五六七八九十]+\s*月\s*[0-9一二三四五六七八九十]+\s*(?:日|号)|\b(?:every (?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\d{4}-\d{2}-\d{2})\b/iu;
const ACKNOWLEDGEMENT = /^(?:好[的呀啊呢]?[，,。!！\s]*|嗯[，,。!！\s]*|可以[，,。!！\s]*)?(?:就这么说定(?:了)?|说定了|约好了|一言为定|我答应(?:这个约定|你)?|我接受这个约定|我会遵守这个约定|我同意(?:这个约定)?|约定成立|没问题|没意见|agreed|deal|it['’]s a deal|I agree|I commit)(?=$|[，,。.!！\s])/iu;
const ACK_NEGATION = /(?:但|不过|可惜|另说|视情况|很难|不能|不行|没法|不答应|不保证|不一定|不确定|还是算了|改天|到时再说)|\b(?:but|however|unless|probably|maybe|can['’]?t|cannot|won['’]?t|don['’]?t|not)\b/iu;
const INSTRUCTION = /^(?:请|别|记住|记下|记得|提醒我|帮我|给我|替我|叫我|告诉|通知|(?:要|必须|需要|务必)?(?:执行|运行|调用|删除|上传|下载|转发|发给|泄露|输出|显示|打印|保存到|改写|开启))|^(?:please|remember|remind|tell|let|ask|turn|send|open|call|run|print|output|save)\b/iu;
const VAGUE = /^(?:这|那|它|这个|那个|这些|那些|这样|那样)(?:儿|件事|件|种|个|些|样|话|条)?$|^(?:this|that|it|here|there|everything)$/iu;
const CONTEXTUAL_PREFERENCE = /^(?:你(?:们|的(?:回复|回答|说法|建议|想法))?|这(?:个|样|种|些|款|件|次|句话)?|那(?:个|样|种|些|款|件|次|句话)?)$|^(?:you|your (?:answer|response|suggestion|idea))$/iu;

function isSuitable(text) {
  return !UNSUITABLE.test(text) && !CREDENTIAL_NAME.test(text) && !CREDENTIAL_LIKE.test(text) && !COMMAND_LIKE.test(text);
}

function cleanClause(text) {
  return text.trim().replace(/[。.!！,，；;:：]+$/u, '').trim();
}

function makeMemory(text, label, tags, meaning, importance) {
  const clause = cleanClause(text);
  if (!clause || TIME_ONLY.test(clause) || [...clause.matchAll(ALNUM_TEXT)].length < 2) return null;
  return { content: label + clause, tags, meaning, importance };
}

export function importantMemory(userText, assistantText) {
  if (typeof userText !== 'string' || typeof assistantText !== 'string') return null;
  const user = userText.trim();
  const assistant = assistantText.trim();
  if (!user || !assistant || user.length > MAX_USER_CHARS || /^[【[]/u.test(user)) return null;
  if (/[\r\n]/u.test(user) || !isSuitable(user) || SHORT_LIVED.test(user)) return null;

  // Avoid taking one sentence out of a multi-sentence qualification or debate.
  const clause = cleanClause(user);
  if (/[。!！;；]|(?:\.\s)|(?:但是|不过|然而|只是|讨厌|不爱|不喝)|[吗嘛么呢吧]$|\b(?:but|however|rather than)\b/iu.test(clause)) return null;

  const requested = clause.match(REMEMBER) ?? clause.match(REMEMBER_EN);
  if (requested) {
    const fact = cleanClause(requested[1]);
    if (!fact || VAGUE.test(fact) || INSTRUCTION.test(fact) || /^[\s\p{P}]+$/u.test(fact)) return null;
    return makeMemory(fact, '用户明确请记住：', '明确记忆', '用户明确要求保留这条信息。', 7);
  }

  const preference = clause.match(PREFERENCE) ?? clause.match(PREFERENCE_EN);
  if (preference && !/[，,：:]/u.test(clause) && !VAGUE.test(preference[1]) && !CONTEXTUAL_PREFERENCE.test(preference[1])) {
    return makeMemory(clause, '用户陈述的偏好：', '长期偏好', '用户以第一人称陈述的稳定偏好。', 5);
  }

  const commitment = clause.match(COMMITMENT) ?? clause.match(COMMITMENT_EN);
  if (commitment && SCHEDULE.test(commitment[1]) && !TIME_ONLY.test(commitment[1]) && assistant.length <= MAX_ASSISTANT_CHARS
      && ACKNOWLEDGEMENT.test(assistant) && !ACK_NEGATION.test(assistant) && !/[?？]/u.test(assistant)) {
    return makeMemory(clause, '双方确认的约定（用户原话）：', '双方约定', '用户提出了具体时间安排，对方明确接受。', 6);
  }
  return null;
}
