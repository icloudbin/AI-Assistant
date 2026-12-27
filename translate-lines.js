// translate-lines.js
//
// Deterministic, format-preserving translation. Asking a model to "keep the
// format" is unreliable, so the layout is never delegated to it:
//   1. The source text is split into lines. Blank lines, indentation, trailing
//      horizontal whitespace, list markers / numbering ("1.", "-", "•", "#",
//      ">") and lines with no letters (separators, bare numbers) stay in code.
//   2. Only the translatable text of each remaining line is sent to the model,
//      tagged "[n] text".
//   3. The model's "[n] translation" lines are streamed back through
//      LineTranslator, which re-inserts the original structure around each
//      translation. A missing line falls back to its original text; extra
//      commentary from the model is dropped.
// The result always has exactly the same line layout as the source.

import { cutAtCodePointBoundary } from "./models.js";
// ---- which Chinese VARIANT an echo is written in ------------------------------
// A Simplified-Chinese translation that comes back in Traditional script (or
// the reverse) has not been translated as asked: a Traditional source line
// echoed into a zh-CN translation used to count as done (kanjiOnlyMax is
// infinite for zh, and both variants are p{Script=Han}). The variant is
// decided by DISTINCT diagnostic characters: a character is simplified-only
// when Unihan (18.0.0) maps a traditional character to it and it never maps
// anywhere itself (kSimplifiedVariant/kTraditionalVariant; self-mappings like
// 这 -> 这 這 ignored), traditional-only the other way round, filtered to the
// kIICore commonly-used core set. Characters both variants write the same way
// (台 面 后 里 ...) sit in neither table, and a short line or a tie is
// "unknown": decided only when one side has >= 3 distinct diagnostics AND
// leads by >= 2, so noise characters can never misclassify on their own.
// Generated from Unihan.zip; regenerate with the probes in
// C:/Work/tmp/unihan-variants/ if the tables are ever refreshed.
const ZH_SIMPLIFIED_ONLY = new Set("㧟㭎䜣万与丑专业丛东丝丢两严丧个丰临为丽举么义乌乐乔习乡书买乱了争于亏云亚产亩亲亵亿仅仆从仑仓仪们价众优伙会伞伟传伤伥伦伪伫体余佣侠侣侥侦侧侨侩侪侬俣俦俨俩俪俭借债倾偻偿傥傧储傩儿克兑兖党兰关兴兹养兽内冈册写军农冬冯冲决况冻净准凉减凑凛几凤凭凯出击凿刍划刘则刚创删别刮制刹刽刿剂剐剑剥剧劝办务劢动励劲劳势勋匀匮区医千华协单卖卜卢卤卫却卷厂厅历厉压厌厕厘厢厦厨厩厮县叁参叆双发变叙叠只台叶号叹叽吁合同后向吓吕吗吨听启吴呐呓呕呗员呛呜咏咙咛咝咤咸响哑哒哔哗哝哟唠唢唤啧啬啭啮啰啸喷喽嗫嗳嘘嘤嘱噜嚣回团园困囱围囵国图圆圣场坂坏块坚坛坜坝坞坟坠垄垅垒垦垩垫垭埙埚堑堕墙壮声壳壶处备复够头夸夹夺奁奂奋奖奥奨奸妆妇妈妩妪妫姗姜姹娄娅娆娇娈娱娲娴婴婵婶媪嫒嫔孙学孪宁宝实宠审宪宫家宽宾寝对寻导寿将尔尘尝尧尴尸尽层屉届属屡屿岁岂岖岗岘岚岛岭岿峄峡峥峦崂崃崭嵘嵝巅巩币帅师帏帐帘帜带帧帮帱帼幂干并广庄庆庐库应庙庞废开异弃弑张弥弯弹强归当录彝彦彻征径徕御忆忏志忧忾怀态怂怅怆怜总怼恋恒恳恶恸恺恻恼恽悦悬悭悯惊惧惨惩惫惬惭惮惯愠愤愿慑懑懒戆戏战戯户才扑执扩扪扫扬扰折抚抛抠抡抢护报担拟拢拣拥拦拧拨择挂挙挚挛挝挞挟挠挡挣挤挥挽捞损捡换捣据掳掴掷掸掺揽揾揿搀搁搂搅携摄摆摇摈摊撑撵撷擞攒敌敛数斋斓斗斩断旋无旧时旷旸昙昼显晋晒晓晔晕晖暂暧曲术朱朴机杀杂权杆条来杨杰松板极构枞枢枣枪枫枭柜柠栅标栈栉栋栌栎栏树栖栗样栾桠桢档桥桦桧桨桩梦梼检棂椁椟椭楼榄榈榉槛槟横樱橱橹檩欢欧歼殇残殒殓殚殡殴毁毕毙毡气氢氩汇汉汤汹沄沈沟没沣沤沥沦沧沩沪泞注泪泸泻泼泽泾洁洒洼浅浆浇浈浊测浍济浏浑浒浓浔涂涛涝涞涟涡涢涣涤润涧涨涩淀渊渍渎渐渑渔渗温湾湿溃溅溇滚滞滟满滢滤滥滦滨滩漓潇潋潍潜潴澜濑濒灏灭灯灵灶灾灿炀炉炜点炼炽烁烂烃烛烟烦烧烨烩烫烬热焕焖焘爱爷牍牦牵牺犊状犷犹狈狞独狭狮狰狱狲猎猕猡猪猫猬献獭玑玙玚玛玮环现玺珐珑珰珲琏琐琼瑶璎瓒瓯电画畅畴疖疗疟疡疮疯疱疴症痈痉痒痨痪痫瘘瘪瘫瘾癞癣癫皑皱盏盐监盖盗盘眬着睁睐睑瞒瞩矫矶矾矿砀码砖砚砺砻砾础硕硚确硷碍碛礼祢祯祷祸禀禄禅离秃秆秋种积称秽税稣稳穑穷窃窍窑窜窝窥窦竖竞笃笋笔笺笼筑筚筛筝筹签简箩箪箫篓篮篱籁籴类粤粪粮系紧累纠红纣纤纥约级纨纪纫纬纭纯纰纱纲纳纵纶纷纸纹纺纽线绀练组绅细织终绉绊绌绍绎经绑绒结绕绘给绚绛络绝绞统绢绣绥绦继绩绪绫续绮绯绰绳维绵绶绷绸绺综绽绾绿缀缂缄缅缆缇缈缉缎缓缔缕编缘缙缚缛缜缝缠缢缤缥缦缨缩缪缫缭缮缰缲缴罂网罗罚罢罴羁羟翘翚耸耻聂聋职联聩聪肃肠肤肮肴肾肿胀胁胆胜胡胧胫胶脉脍脏脐脑脓脔脚脱脸腊腭腻腾膑臜致舆舍舰舱艰艳艺节芜芦芸苇苋苌苍苎苏苹范茎茏茔茕茧荆荐荚荜荞荟荠荡荣荤荥荦荧荨荩荪荫药莅莱莲莳莴获莹莺莼萝萤营萦萧萨葱蒋蒌蓝蓟蓦蔑蔷蔺蔼蕲蕴薮藓蘖虏虑虚虫虬虽虾蚀蚁蚂蚕蛊蛎蛮蛰蛲蜕蜗蜡蝇蝈蝉蝼螨螭衅衔补表衬衮袄袅袜袭装裆裤褛褴褵见观规觅视览觉觊觋觎觐觑觞触誉誊计订讣认讥讧讨让讪讫训议讯记讲讳讴讶讷许讹论讼讽设访诀证诂诃评诅识诈诉诊诋诌词诏译诒诔试诗诘诙诚诛话诞诟诠诡询诣诤该详诧诩诫诬语诮误诰诱诲诳说诵请诸诺读诽课诿谀谁调谄谅谆谈谊谋谌谍谎谏谐谑谒谓谔谕谗谙谚谛谜谟谠谡谢谣谤谥谦谧谨谩谬谭谮谯谰谱谲谴谶谷贝贞负贡财责贤败账货质贩贪贫贬购贮贯贰贱贲贴贵贷贸费贺贻贼贽贾贿赀赁赂赃资赅赈赉赊赋赌赎赏赐赓赔赖赘赚赛赜赝赞赟赠赡赢赣赵赶趋趸跃跄践跷跹跻踊踌踪踯蹑蹒蹰蹿躏躯车轧轨轩轫转轭轮软轰轱轴轶轸轹轻轼载轿较辄辅辆辇辈辉辊辍辎辐辑输辔辕辖辗辘辙辞辟辩辫边辽达迁过迈运还这进远违连迟迩迳迹适选逊递逻遗遥邓邝邬邮邹邺邻郁郏郐郑郓郦郧郸酝酱酽酿采释里鉴銮錾针钉钊钍钎钏钒钓钗钙钛钝钞钟钠钡钢钣钥钦钧钨钩钮钰钱钳钴钵钹钻钼钾钿铀铁铂铃铄铅铆铉铊铎铐铛铜铝铠铡铢铣铤铧铨铬铭铮铯铰铱铲铳铵银铸铺链铿销锁锂锄锅锈锉锋锌锏锐锑锒锗错锚锟锡锢锣锤锥锦锨锭键锯锰锱锲锴锵锷锹锺锻镀镁镂镇镉镊镌镍镐镑镕镖镗镘镛镜镢镣镫镭镯镰镳镶长门闩闪闫闭问闯闰闱闲闳间闵闷闸闹闺闻闽闾阀阁阂阄阅阆阈阉阋阎阐阑阔阕阖阗阙阚队阳阴阵阶际陆陇陈陉陕陨险随隐隶隽难雏雳雾霁霉霭靓静面靥鞑韦韧韩韪韫韬韵页顶顷项顺须顼顽顾顿颁颂预颅领颇颈颉颊颌颍颏颐频颓颔颖颗题颚颛颜额颞颠颢颤颦颧风飒飓飕飘飙飞飨餍饤饥饨饪饬饭饮饯饰饱饲饴饵饶饷饸饹饺饼饽饾饿馀馁馃馄馅馆馈馊馋馍馏馐馑馒馔马驭驮驯驰驱驳驴驶驷驸驹驻驼驽驾驿骁骂骄骅骆骇骈骊骋验骏骑骗骚骛骞骠骡骤骥骧髅髋鬓魇魉鱼鱿鲁鲇鲈鲋鲍鲑鲜鲟鲢鲤鲧鲨鲫鲭鲮鲲鲳鲵鲸鳃鳄鳅鳌鳍鳏鳔鳕鳖鳗鳙鳜鳝鳞鳟鸟鸠鸡鸢鸣鸥鸦鸨鸩鸪鸭鸮鸯鸳鸵鸽鸾鸿鹃鹄鹅鹈鹉鹊鹌鹏鹑鹕鹜鹞鹤鹦鹧鹫鹬鹭鹮鹰鹳麦麸麹黄黩鼋鼹齐齑齿龃龄龇龈龉龊龋龌龙龚龛龟𠻗".split(""));
const ZH_TRADITIONAL_ONLY = new Set("䁪䱽䲁䲅䴈丟並乾亂亞佇併來侖侶係俓俔俠俥倀倆倈倉個們倫偉側偵偽傑傖傘備傢傭傯傳債傷傾僂僅僉働僑僕僞僥僨僩價儀儁儂億儅儈儉儐儔儕儘償優儲儷儸儺儻儼兌兒兗內兩冊冪凈凍凜凱別刪剄則剋剎剛剝剴創劃劇劉劊劍劏劑勁動務勛勝勞勢勣勵勸勻匭匯匱區協卨卻厙厠厭厲厴參叢吒吳吶呂員唄唓問啓啞啟喎喚喪喬單喲嗆嗇嗎嗚嗧嗩嗶嘆嘍嘓嘔嘖嘗嘜嘩嘮嘯嘰嘸噁噓噚噝噠噥噯噴噸噹嚀嚇嚐嚕嚙嚦嚨嚬嚮嚱嚴嚶嚿囀囁囂囃囈囉囌囑囪圇國圍園圓圖團垵埡埰執堅堈堊堝堯報場塊塋塏塒塗塢塤塵塹塼墊墜墮墳墻墾壇壓壘壙壞壟壢壩壯壺壼壽夠夢夥夾奐奧奩奪奫奬奮奼妝姍姦娛婁婦婭媜媧媼媽嫈嫗嫵嫻嬃嬅嬈嬋嬌嬝嬡嬤嬪嬰嬸孋孌孫學孻孿宮寢實寧審寫寬寯寵寶將專尋對導尷屆屍屓屜屢層屨屬岡峴島峽崍崗崙崠崢嵐嶄嶇嶔嶠嶢嶪嶮嶸嶺嶼嶽巒巔巖帥師帳帶幀幃幗幟幣幫幹幺幾庫廁廂廄廈廔廚廝廟廠廡廢廣廬廳弒張強彆彈彌彎彙彥後徑從徠復徵徹恆恥悅悵悶惡惱惲惻愛愜愴愷愾慄態慍慘慙慚慟慣慤慫慮慳慶憂憊憐憑憚憤憫憮憲憶懇應懍懞懟懣懨懲懶懷懸懺懼懾戀戇戔戩戰戱戲戶拋挾捨捫捲掃掄掙掛採揀揚換揮損搖搗搵搶摀摃摑摜摟摯摳摶摺摻撈撐撓撥撫撲撳撻撾撿擁擄擇擊擋擔據擠擣擥擧擬擰擱擲擴擷擺擻擾攄攆攏攔攖攙攜攝攞攢攣攤攪攬敗敘敵數斂斃斅斕斬斷於昜時晉晛晝暈暉暐暘暢暫曄曆曇曉曖曠曬書會朧東柵桿梔梘條梟梲棄棖棗棟棧棲椏椚楊楓楨業極榮構槍槤槨槳槻樁樂樅樓標樞樣樫樸樹樺橈橋橚機橢橫檉檔檜檢檣檮檯檳檸檻櫃櫓櫚櫛櫝櫟櫥櫧櫨櫪櫫櫬櫱櫳櫶櫸櫻欄權欐欒欖欞欽歐歛歟歡歲歷歸歿殘殞殤殫殮殯殲殺殻殼毀毆毚氈氣氫氬氳決沒沖況洶浹浿涇涷涼淚淥淪淵淺渙減渦測渾湊湞湯準溝溫滄滅滌滎滬滯滲滷滸滾滿漁漚漢漣漬漲漸漿潁潑潔潚潛潣潤潯潰澀澆澇澐澗澠澤澦澮澱澾濁濃濊濕濘濚濛濟濤濫濰濱濺濾瀁瀅瀆瀉瀋瀏瀕瀘瀝瀟瀦瀧瀨瀯瀰瀲瀾灃灑灕灘灝灠灣灤災為烏烴無煇煉煒煙煥煩煬熉熒熗熱熲熾燁燈燒燙燜營燦燭燴燵燶燼燾爍爐爛爭爲爺爾牆牘牽犖犢犧狀狹狽猙猶猻獁獄獅獎獢獨獪獰獲獵獷獸獺獻獼玀現琺琿瑋瑙瑣瑤瑩瑪瑲瑽璉璊璡璣璦環璵璸璹璽瓊瓏瓓瓔瓚甌產産畝畢畫異當疇疊痙痾瘋瘍瘓瘞瘡瘧瘺瘻療癆癇癎癘癟癢癤癥癩癪癬癮癰癱癲發皚皰皸皺盜盞盡監盤盧盪眥眾睍睏睜睞睪瞓瞞瞭瞼矇矓矚矯硃硤硯碩確碼磚磧磯磵礎礒礙礦礪礫礬礱祿禍禎禕禡禦禪禮禰禱禿秈稅稈稟種稱穀穌積穎穠穡穢穨穩穫窩窪窮窯窺竄竅竇竈竊竪競筆筍筧箋箏節範築篤篩篳簀簍簞簡簣簫簽簾籃籌籔籙籜籟籠籣籤籬籮籲粵糝糞糧糰糴糶糺糾紀紂約紅紆紇紈紉紋納紐紓純紕紗紘紙級紛紜紡紬細紱紲紳紵紹紺紼絀終絃組絅絆結絓絕絖絝絞絡絢絣給絨絪絰統絲絳絶絹絺絽絿綁綉綎綏經綜綞綠綢綣綫綬維綯綰綱網綴綵綸綺綻綽綾綿緄緇緊緋総緑緒緘緙線緝緞締緡緣編緩緬緯緲練緹緻縈縉縊縋縐縑縒縕縛縝縞縟縡縣縧縫縭縮縯縱縲縳縴縵縷縹總績縿繃繅繆繈繒織繕繖繙繚繞繡繩繪繫繭繮繰繳繹繻繼繽繾纈續纍纏纓纔纖纘纜缽罈罌罎罰罵罷羅羆羈羋羥義習翬翹聖聞聯聰聲聳聵聶職聽聾肅脅脈脛脫脹腎腦腫腳腸膚膠膩膶膽膾膿臉臍臏臘臚臟臠臢臨臺與興舉舊艙艤艦艱艷芻茲荊莊莖莢莧華萇萊萬萵葉著葦葯葷蒍蒔蒞蒼蓀蓋蓮蓯蓴蓽蔔蔞蔣蔥蔦蔭蔯蔿蕁蕎蕓蕩蕪蕭薀薈薊薌薑薔薦薩薺藉藍藎藝藥藪藷藹藺蘄蘆蘇蘊蘋蘚蘞蘢蘭蘿處虛虜號虧虯蛺蛻蜆蝀蝕蝟蝦蝸螞螢螻蟄蟈蟎蟬蟯蟲蟳蟷蟻蠅蠑蠟蠣蠱蠶蠻衆衊術衛衝衹袞裊裏補裝裡製複褌褘褲褸褻襖襠襤襪襬襯襲襴覆見規覓視覗覜覡覤覦覩親覬覯覲覷覺覽覿觀觴觸訂訃計訊訌討訏訐訑訓訕訖託記訛訝訟訢訣訥訪設許訴訶診註詁詆詎詐詑詒詔評詖詛詞詠詡詢詣試詨詩詫詬詭詮詰話該詳詵詻詼誂誅誆誇誌認誑誕誘誚語誠誡誣誤誥誦誧誨說説誰課誶誹誼誾調諂諄談諉請諌諍諏諒論諗諛諜諝諢諤諦諧諫諭諮諱諳諴諶諷諸諺諼諾謀謁謂謄謅謊謎謐謔謖謗謙謚講謝謠謡謨謫謬謳謹謾譁譆證譊譎譏譖識譙譚譜譟譠譫譯議譴護譽譿讀變讌讎讒讓讖讚讜讞豈豎豐豬貓貝貞負財貢貧貨販貪貫責貯貰貲貳貴貶買貸費貼貽貿賀賁賂賃賄賅資賈賊賑賒賓賚賛賜賞賠賡賢賣賤賦質賬賭賰賴賸賺賻購賽贄贅贇贈贊贋贍贏贓贔贖贗贛趕趙趨跡踐踴蹌蹔蹕蹟蹣蹤蹺蹻躀躂躉躊躋躍躑躓躕躡躥躪軀車軋軌軍軏軒軔軚軛軟軨軫軲軸軻軼軾較輅載輊輋輒輓輔輕輛輜輝輞輟輥輦輩輪輯輳輸輹輻輾輿轂轄轅轆轉轍轎轔轝轟轡轢轤辦辭辮辯農迴逕這連進運過達違遙遜遞遠適遲遶遷選遺遼邁還邇邊邏邐郵鄉鄒鄔鄧鄭鄰鄲鄴鄺酈醜醞醫醬醱釀釁釅釋釐釗釘釙針釣釦釧釩釪釭釵鈀鈁鈇鈈鈉鈊鈍鈎鈐鈑鈒鈔鈕鈗鈜鈞鈣鈦鈪鈮鈴鈷鈸鈹鈺鈽鈾鈿鉀鉅鉈鉉鉋鉍鉐鉑鉗鉚鉛鉞鉢鉤鉥鉦鉬鉭鉷鉸鉺鉻鉼鉾銀銃銅銊銑銓銖銘銚銛銜銥銦銧銨銫銬銲銳銶銷銹銻銼鋁鋃鋅鋇鋉鋌鋏鋐鋒鋕鋤鋥鋪鋭鋯鋰鋲鋸鋼錂錆錏錐錕錘錙錚錛錞錟錠錡錢錣錤錦錧錨錩錫錬錮錯録錳錶錸錺鍇鍈鍊鍋鍍鍑鍔鍘鍚鍛鍜鍠鍤鍥鍬鍮鍰鍵鍶鍺鍼鍾鎂鎊鎌鎔鎖鎗鎘鎚鎡鎢鎣鎤鎧鎩鎬鎮鎯鎰鎳鎵鎷鏃鏄鏈鏋鏍鏑鏗鏘鏜鏝鏞鏟鏡鏢鏤鏨鏵鏹鏽鐃鐄鐏鐐鐘鐙鐥鐧鐫鐮鐲鐳鐵鐶鐸鐺鐿鑄鑊鑌鑑鑒鑛鑞鑠鑣鑪鑰鑲鑵鑷鑼鑽鑾鑿長門閂閃閉開閎閏閑閒間閔閘閡関閣閤閥閨閩閪閫閬閭閱閲閹閻閼閾闆闇闈闊闋闌闐闔闕闖闘關闡闢阪陘陝陣陰陳陸陽隊階隕際隨險隱隲隴隸隻雋雖雙雛雜雞離難雲電霧霽靂靄靆靈靉靚靜靦靨鞏鞦韁韃韆韉韋韌韓韙韜韞韡韻響頁頂頃項順頇須頊頌頎預頑頒頓頗領頜頡頤頫頭頰頴頷頸頹頻頽顆題額顎顏顓顔顕顗願顙顛類顢顥顧顫顯顰顱顳顴風颯颱颳颶颺颼飄飆飇飈飛飢飩飪飭飯飲飴飼飽飾餃餅餉養餌餑餒餓餘餚餛餞餡館餬餵餸餽餾餿饅饈饉饋饌饍饑饒饗饜饞馬馭馮馱馳馴馹駁駐駑駒駕駘駙駛駝駟駢駭駱駸駿騁騅騎騏騖騙騫騮騯騰騵騶騷騾驀驁驃驄驅驊驌驍驕驗驚驛驟驢驤驥驩驪驫骯髏髒體髕髖髮鬆鬍鬚鬢鬥鬧鬩鬮鬱魎魘魚魟魠魨魯魴魷魽鮋鮎鮐鮑鮒鮓鮟鮨鮪鮫鮭鮮鮸鯀鯁鯇鯈鯉鯊鯒鯓鯔鯖鯗鯙鯛鯝鯡鯤鯧鯨鯪鯰鯱鯷鯽鰂鰆鰈鰉鰊鰌鰍鰐鰒鰓鰕鰜鰡鰤鰥鰭鰮鰯鰱鰲鰹鰻鰾鱇鱈鱉鱒鱔鱖鱗鱘鱙鱟鱠鱧鱲鱷鱸鱺鳥鳧鳩鳳鳴鳶鴃鴆鴇鴈鴉鴒鴕鴛鴝鴞鴟鴣鴦鴨鴫鴷鴻鴽鴿鵄鵑鵜鵝鵟鵠鵡鵪鵬鵯鵰鵲鵺鶆鶇鶉鶖鶘鶚鶤鶩鶯鶲鶴鶺鶼鷂鷄鷓鷗鷥鷦鷲鷸鷹鷺鷿鸕鸚鸛鸝鸞鹵鹹鹼鹽麗麥麩麪麴麵麼黃黌點黨黴黷黽黿鼈鼕鼴齊齋齎齒齙齜齟齡齣齦齧齪齬齲齷龍龐龔龕龜𠼮𡁯𢳂𢺳𤓓𦧺𧨾𨈇𨋢𨳒𩶘".split(""));

// "hans" | "hant" | null (unknown: no decision, treated as the same variant).
function zhVariantOf(text) {
  const seenSimp = new Set();
  const seenTrad = new Set();
  for (const ch of text) {
    if (ZH_SIMPLIFIED_ONLY.has(ch)) seenSimp.add(ch);
    else if (ZH_TRADITIONAL_ONLY.has(ch)) seenTrad.add(ch);
  }
  const s = seenSimp.size;
  const t = seenTrad.size;
  if (s >= 3 && s >= t + 2) return "hans";
  if (t >= 3 && t >= s + 2) return "hant";
  return null;
}


// List markers / numbering that stay in code: latin "1."/"1)" (the space
// after is mandatory so "3.14" never loses its "3."), CJK enumerators
// "1、"/"一、" (written tight against the text, so no space required),
// en/em-dash bullets, and markdown "#".
const PREFIX_RE = /^(\s*(?:>\s?)*(?:(?:\d+[.)]\s+|[一二三四五六七八九十]{1,3}[、.]\s*|\d+[、．]\s*|[-*+•·◦▪–—]\s+|#{1,6}\s+))?)/;
// A fence may sit inside a blockquote; content.js emits every quoted line
// with a "> " prefix, so "> ```" must toggle the fence state too - otherwise
// quoted code is sent to the model as translatable text and gets garbled.
const FENCE_RE = /^\s*(?:>\s?)*(```|~~~)/;
// A line that merely CONTAINS ``` (an inline span like "```code``` more")
// is not a fence: the span opens and closes on the same line, so only an
// ODD number of ```/~~~ runs toggles the fence state. Without this check a
// transcript line starting with ``` turned every following line into "code"
// and - via the identity fallback - silently skipped the whole translation.
const FENCE_RUN_RE = /```|~~~/g;
const IMAGE_LINE_RE = /^\s*!\[[^\]]*\]\([^)]*\)\s*$/;
// Things the model must never touch: inline code, link/image targets, bare
// URLs. Link targets may contain one balanced parenthesis level
// (Wikipedia-style ".../Foo_(bar)") - without it the target was cut at the
// inner ")" and a stray ")" stayed in the translatable text.
// A literal {{U0}}-style token already present in the SOURCE (a page about
// template syntax, or this protocol itself) must also be protected: left
// alone, restore() rewrote it to the line's own protected token at that
// index ("use the token {{U0}}" became "use the token https://..."). Being
// protected, it round-trips to itself whatever index it receives.
const PROTECT_RE = /`[^`\n]+`|\]\((?:[^()\s]|\([^()\s]*\))+\)|https?:\/\/[^\s)\]>]+|\{\{\s*U\d+\s*\}\}/g;

function protect(body) {
  const tokens = [];
  const text = body.replace(PROTECT_RE, (m) => {
    const id = tokens.length;
    if (m.startsWith("](")) {
      const url = m.slice(2, m.indexOf(")") >= 0 ? m.lastIndexOf(")") : m.length);
      tokens.push(url);
      return `]({{U${id}}})`;
    }
    tokens.push(m);
    return `{{U${id}}}`;
  });
  return { text, tokens };
}

function restore(text, tokens) {
  return tokens.length ? text.replace(/\{\{\s*U(\d+)\s*\}\}/g, (m, i) => (tokens[Number(i)] ?? m)) : text;
}

// Whether the model's raw reply kept exactly the line's {{Un}} tokens.
// restore() can only replace tokens that are still present: a model that drops
// {{U0}} silently deletes the URL / inline code / link target from the output,
// and a hallucinated {{U5}} would print as literal garbage. The check compares
// the MULTISETOF token VALUES the reply references against the line's own
// token values - exact, and immune to two traps: substring-matching restored
// values (an inline-code token like `a` is a substring of almost any sentence)
// and same-value tokens (a reply that writes {{U0}} twice for {{U0}}+{{U1}}
// restores to the correct text when both tokens hold the same URL, so raw
// index coverage would false-flag it). A violation marks the line
// untranslated: the original line (value intact) is written and the line
// counts toward `missing`, which fires the missing-lines NOTICE and gives the
// single-batch replay its chance.
function tokensKept(heldText, tokens) {
  const actual = [...heldText.matchAll(/\{\{\s*U(\d+)\s*\}\}/g)]
    .map((m) => tokens[Number(m[1])])
    .sort();
  const expected = [...tokens].sort();
  return actual.length === expected.length && actual.every((v, i) => v === expected[i]);
}
const HAS_LETTER_RE = /\p{L}/u;
// Whitespace-insensitive equality: a model that "translates" a line by echoing
// it back (with its own line wrapping re-joined) has not translated it.
const collapseWs = (s) => s.replace(/\s+/g, " ").trim();

// ---- echoes that are not misses ----------------------------------------------
// A model may hand a line back unchanged because it SHOULD stay as it is: a
// brand or product name ("GitHub"), an acronym ("OK"), an identifier, a shell
// command ("npm install"), a number with a unit, or a line holding nothing but
// protected spans (a URL, inline code). Counting those as untranslated fired the
// single-batch replay (a whole second request, whose echo was judged missing
// again) and a "N lines were not translated" notice for a translation that was
// in fact complete; multi-batch translations showed the same false notice.
//
// So a SHORT echo that does not read like a sentence is accepted. A sentence
// echoed back - 4+ words, sentence case ("Hello world"), or a closing full stop /
// question mark - is still a miss: that is how a lazy or confused reply looks,
// and the replay / notice is the right response to it. Text in another script is
// waved through only when it is in the TARGET language's own script (see
// inTargetLanguage below): without that, a line in another script may simply be
// in a language other than the target, so an echo of it keeps counting as
// untranslated.

// A Latin run that OPENS with one of these words frames a question or an
// instruction around the CJK term it wraps ("What does 营业时间 mean?",
// "Please read 营业时间 carefully."): prose the model should have translated,
// not a name dropped into a Chinese sentence. A proper noun ("Hello world")
// does not open a frame.
const LATIN_FRAME_OPENER_RE = /^(?:what|how|why|when|where|who|which|whom|whose|whether|is|are|was|were|do|does|did|can|could|should|would|will|shall|may|might|must|please|pls|plz|kindly|tell|show|give|list|explain|summarize|summarise|describe|translate|find|check)\b/i;

const SHORT_ECHO_MAX_WORDS = 3;
const PROTECTED_TOKEN_RE = /\{\{\s*U\d+\s*\}\}/g;
const LATIN_TEXT_RE = /^[\s\p{Script=Latin}\p{M}\p{N}\p{P}\p{S}\p{Z}]+$/u;
const bareWord = (w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

// Whether a piece of Latin-script text reads like a name, a term or a command
// rather than a sentence.
function shortLatinEcho(text) {
  const words = text.split(/\s+/).filter((w) => HAS_LETTER_RE.test(w));
  if (words.length > SHORT_ECHO_MAX_WORDS) return false;
  if (words.length > 1) {
    const [first, ...others] = words.map(bareWord);
    // "Hello world": a capitalized word followed by ordinary lowercase words is
    // a sentence. "Visual Studio Code", "NEW RELEASE" and "npm install" are not.
    const sentenceCase = /^\p{Lu}\p{Ll}+$/u.test(first) && others.some((w) => /^\p{Ll}[\p{Ll}'’-]*$/u.test(w));
    const sentenceEnd = /[.!?…]["'”’)\]]*$/.test(text);
    if (sentenceCase || sentenceEnd) return false;
  }
  return true;
}

// ---- echoes in the target language ---------------------------------------------
// A line that is ALREADY in the language being translated into comes back
// unchanged from a correct model: a Chinese line on a page translated into
// Chinese, a kanji heading in a translation into Japanese. Only Latin-script
// echoes were accepted, so each of these counted as untranslated - on a bilingual
// page the single-batch replay (a second request, whose echo was judged missing
// again) and a "N lines were not translated" notice for a translation that was in
// fact complete.
//
// The side panel sends the target language with the request ("zh-CN", "ja", ...)
// and LineTranslator accepts an echo that is written in that language's script.
// Only languages whose script sets them apart can be recognised from the text:
// English, French and Spanish are all Latin script, so an English sentence echoed
// into an English translation still counts as a miss, and so does a Traditional
// Chinese line echoed into a Simplified Chinese one. Without a target, or with
// one that is not listed here, nothing changes.
//
//   zh - Han (and Bopomofo). Kana or Hangul in the line means it is Japanese or
//        Korean, which is not the target, so it is not accepted.
//   ja - Han, Hiragana and Katakana. Han alone is also how Chinese is written,
//        and Japanese sentences carry kana, so a LONG kanji-only line is taken
//        for Chinese; a short one is a name or a label ("東京", "会社概要").
//
// What is not in the target script must be Latin and short ("使用 React 构建",
// "Visual Studio Code をインストール"): a Latin phrase of four words or more inside
// the line is prose that should have been translated, so it is not accepted.
const JA_KANJI_ONLY_MAX = 8;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAN_G_RE = /\p{Script=Han}/gu;
// Boundaries for the Latin-phrase check: runs of target-script letters and of CJK
// punctuation (、，。：「」（） and the other full-width marks), so that a list of
// names - "Visual Studio Code、GitHub Copilot、Docker Desktop" - is judged one
// name at a time, not as one long phrase.
const CJK_SCRIPT_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\u{3000}-\u{303f}\u{ff01}-\u{ff0f}\u{ff1a}-\u{ff20}\u{ff3b}-\u{ff40}\u{ff5b}-\u{ff65}]+/u;
// A letter that belongs to neither the listed scripts nor to Latin / Common /
// Inherited (the neutral scripts: digits, symbols, the katakana long-vowel mark).
const foreignLetterRe = (scripts) =>
  new RegExp(`(?![${scripts.map((s) => `\\p{Script=${s}}`).join("")}\\p{Script=Latin}\\p{Script=Common}\\p{Script=Inherited}])\\p{L}`, "u");
const TARGET_SCRIPTS = {
  zh: {
    own: /[\p{Script=Han}\p{Script=Bopomofo}]/u,
    foreign: foreignLetterRe(["Han", "Bopomofo"]),
    kanjiOnlyMax: Infinity,
  },
  ja: {
    own: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
    foreign: foreignLetterRe(["Han", "Hiragana", "Katakana"]),
    kanjiOnlyMax: JA_KANJI_ONLY_MAX,
  },
};
const LANGUAGE_CODE_RE = /^([A-Za-z]{2,3})(?:[-_][A-Za-z0-9]{1,8}){0,3}$/;

// The script profile for a language code, or null when the text cannot tell the
// language apart (Latin-script languages), the code is not listed, or it is not a
// language code at all (the value comes from a message, so it is not trusted).
function targetProfile(code) {
  if (typeof code !== "string" || code.length > 35) return null;
  const m = LANGUAGE_CODE_RE.exec(code);
  if (!m) return null;
  const base = TARGET_SCRIPTS[m[1].toLowerCase()];
  if (!base) return null;
  // The region/script subtag decides which Chinese variant the echo must be
  // written in. "zh-CN"/"zh-SG"/"zh-Hans" = Simplified, "zh-TW"/"zh-HK"/
  // "zh-MO"/"zh-Hant" = Traditional; a bare "zh" accepts either but not a
  // mixture of both.
  const rest = code.slice(m[1].length).toLowerCase();
  const variant = /^[-_](?:hans|cn|sg|my)/.test(rest) ? "hans"
    : /^[-_](?:hant|tw|hk|mo)/.test(rest) ? "hant"
      : m[1].toLowerCase() === "zh" ? "zh-any" : null;
  return { ...base, variant };
}

function inTargetLanguage(rest, target) {
  if (!target || !target.own.test(rest) || target.foreign.test(rest)) return false;
  // Chinese targets also gate on the variant (see zhVariantOf above): the
  // opposite variant, or a MIX of both, is not what was asked for. "Unknown"
  // (short lines, shared characters, ties) is accepted exactly as before.
  if (target.variant) {
    const got = zhVariantOf(rest);
    if (target.variant === "zh-any") {
      if (got === null) { /* mixed or undecided */ }
      // A bare "zh" rejects only a confirmed mixture of both variants.
      const hasSimp = [...rest].some((ch) => ZH_SIMPLIFIED_ONLY.has(ch));
      const hasTrad = [...rest].some((ch) => ZH_TRADITIONAL_ONLY.has(ch));
      if (hasSimp && hasTrad) return false;
    } else if (got !== null && got !== target.variant) return false;
  }
  if (!KANA_RE.test(rest) && target.kanjiOnlyMax !== Infinity && (rest.match(HAN_G_RE) || []).length > target.kanjiOnlyMax) return false;
  const pieces = rest.split(CJK_SCRIPT_RUN_RE);
  const wordsOf = (piece) => piece.split(/\s+/).filter((w) => HAS_LETTER_RE.test(w));
  // A Latin run that opens the line with a frame word ("What does ...") is a
  // question/instruction AROUND the CJK term, not a quoted name: prose that
  // should have been translated. ("他说 Hello world 然后走了" starts with CJK,
  // so its "Hello world" piece is a quoted phrase and stays accepted.)
  const firstLatin = pieces.find((piece) => wordsOf(piece).length > 0);
  if (firstLatin) {
    const words = wordsOf(firstLatin);
    if (words.length >= 2 && LATIN_FRAME_OPENER_RE.test(words[0])) return false;
  }
  // ... and a line that ENDS in sentence punctuation while carrying 2+ Latin
  // words is a full sentence frame ("What does 营业时间 mean?"). A lone name
  // with a full stop ("详见 README.") stays accepted.
  const totalLatinWords = pieces.reduce((n, piece) => n + wordsOf(piece).length, 0);
  if (totalLatinWords >= 2 && /[.!?…]["'”’)\]]*$/.test(rest.trim())) return false;
  return pieces.every((piece) => wordsOf(piece).length <= SHORT_ECHO_MAX_WORDS);
}

// `safeText` is the line as the model saw it ({{Un}} in place of every protected
// span, which the model can neither translate nor change). `target` is a profile
// from targetProfile(), or null.
function mayStayUntranslated(safeText, target = null) {
  const rest = safeText.replace(PROTECTED_TOKEN_RE, " ").trim();
  if (!HAS_LETTER_RE.test(rest)) return true; // only protected spans, digits, symbols
  if (inTargetLanguage(rest, target)) return true;
  if (!LATIN_TEXT_RE.test(rest)) return false;
  return shortLatinEcho(rest);
}
// "[3] text" from the model - optionally markdown-escaped as "\[3\] text",
// exactly like PLACEHOLDER_RE tolerates escaped brackets in pii-filter.js.
const TAG_RE = /^\s*\\?\[(\d+)\\?\]\s?(.*)$/;

// An oversized single translatable line is split at this many characters (see
// prepareLineTranslation): comfortably under the 8000-char batch budget, so
// every split line still fits a batch together with its neighbors.
const LINE_SPLIT_CHARS = 4000;

// Splits a body longer than `max` into chunks of at most `max` characters,
// preferring a space so whole words stay together when the script has them.
function splitLongBody(body, max) {
  if (body.length <= max) return [body];
  const chunks = [];
  let rest = body;
  while (rest.length > max) {
    // cutAtCodePointBoundary returns the safe CUT STRING (surrogate-correct),
    // not an index - its length is the next chunk's size.
    const head = cutAtCodePointBoundary(rest, max);
    // Prefer a space so whole words stay together when the script has them.
    const sp = head.lastIndexOf(" ");
    const keep = sp > head.length * 0.5 ? sp + 1 : head.length;
    chunks.push(rest.slice(0, keep));
    rest = rest.slice(keep);
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

// `options.isStaticLine(raw)`: lines the caller declares to be layout rather
// than text - the section markers of a multi-source translation (current page
// + attached files, see models.js isTranslationSectionMarker). They are kept
// exactly like letter-less separators: never numbered, never sent to the model,
// and written back verbatim by LineTranslator as dividers between sections.
export function prepareLineTranslation(source, maxChars = 120000, options = {}) {
  let text = String(source ?? "").replace(/\r\n?/g, "\n");
  let truncated = false;
  if (text.length > maxChars) {
    truncated = true;
    // Cut between code points: a UTF-16 slice can halve an emoji / astral
    // character and send a lone surrogate to the model (every other text cap
    // in the codebase goes through this helper - see models.js).
    text = cutAtCodePointBoundary(text, maxChars);
    const cut = text.lastIndexOf("\n");
    if (cut > 0) text = text.slice(0, cut);
  }
  const rawLines = text.split("\n");
  let inFence = false;
  const lines = [];
  for (const raw of rawLines) {
    const isFence = FENCE_RE.test(raw) && (raw.match(FENCE_RUN_RE) || []).length % 2 === 1;
    if (isFence) inFence = !inFence;
    const prefix = raw.match(PREFIX_RE)[1];
    const bodyAndTrailingWhitespace = raw.slice(prefix.length);
    const trailingWhitespace = bodyAndTrailingWhitespace.match(/[ \t]+$/)?.[0] || "";
    const body = trailingWhitespace
      ? bodyAndTrailingWhitespace.slice(0, -trailingWhitespace.length)
      : bodyAndTrailingWhitespace;
    // Code (inside fences), fence lines, image lines, caller-declared layout
    // lines and letter-less lines stay as they are.
    const translatable = !isFence && !inFence && !IMAGE_LINE_RE.test(raw) && HAS_LETTER_RE.test(body)
      && !(options.isStaticLine && options.isStaticLine(raw));
    if (!translatable) {
      lines.push({ raw, prefix, body, trailingWhitespace, safe: body, tokens: [], translatable: false });
      continue;
    }
    // numberedBatches never splits a line, so one translatable line longer
    // than the batch budget would become a single batch of that size whose
    // reply hits the model's output limit and is cut off - silently, because
    // the cut line still counts as translated. Minified JSON, a code dump and
    // one huge paragraph are real cases (a 100k-char line produced a
    // 100,004-char batch against the 8000-char budget). Split such a body
    // into continuation chunks: each chunk becomes its own numbered line with
    // its own [n] tag, so batching bounds every request and a cut reply
    // degrades to the missing-lines fallback instead of losing the tail. The
    // output layout deviates from the source exactly here (one source line
    // becomes several translated lines) - the alternative was losing the tail
    // of the line entirely.
    const chunks = splitLongBody(body, LINE_SPLIT_CHARS);
    chunks.forEach((chunk, ci) => {
      const p = protect(chunk);
      const last = ci === chunks.length - 1;
      lines.push({
        // Continuation chunks carry their own text as the fallback `raw`: when
        // the model never returns their tag, fill() writes the original chunk
        // instead of an empty line.
        raw: ci === 0 ? raw : chunk,
        prefix: ci === 0 ? prefix : "",
        body: chunk,
        trailingWhitespace: last ? trailingWhitespace : "",
        safe: p.text,
        tokens: p.tokens,
        translatable: true,
        ...(ci > 0 ? { continuation: true } : {}),
      });
    });
  }
  const numbered = lines
    .map((l, i) => (l.translatable ? `[${i + 1}] ${l.safe}` : null))
    .filter((l) => l !== null)
    .join("\n");
  if (!numbered) return null;
  // truncated: the source was longer than maxChars and was cut here.
  // keptChars: how much of the source is being translated.
  return { lines, numbered, truncated, keptChars: text.length };
}

// Splits the numbered translatable lines into batches of at most `maxChars`
// characters (never splitting a line), so a long page is translated with
// several moderate requests instead of one whose reply can hit the model's
// output limit and be cut off. Line numbers stay global, so LineTranslator
// maps every batch back onto the right source line.
export function numberedBatches(prepared, maxChars = 8000) {
  const batches = [];
  let cur = [];
  let len = 0;
  prepared.lines.forEach((l, i) => {
    if (!l.translatable) return;
    const row = `[${i + 1}] ${l.safe}`;
    if (cur.length && len + row.length + 1 > maxChars) {
      batches.push(cur.join("\n"));
      cur = [];
      len = 0;
    }
    cur.push(row);
    len += row.length + 1;
  });
  if (cur.length) batches.push(cur.join("\n"));
  return batches;
}

export class LineTranslator {
  // options.targetLanguage: the language code the text is translated INTO
  // ("zh-CN", "ja", ...). Optional; see "echoes in the target language" above.
  constructor(prepared, emit, options = {}) {
    this.lines = prepared.lines;
    this.emit = emit;
    this.target = targetProfile(options?.targetLanguage);
    this.buf = "";
    this.next = 0;          // next source line index to output
    this.heldId = -1;       // index of the model line currently being collected
    this.heldText = "";
    this.skipping = false;  // inside a duplicate / out-of-range model line
    this.wrote = false;
    this.expected = prepared.lines.filter((l) => l.translatable).length;
    this.translated = 0;    // lines for which the model actually returned text
  }

  // Source lines that fell back to their original text because the model never
  // returned a translation for them (e.g. its reply was cut off).
  get missing() {
    return Math.max(0, this.expected - this.translated);
  }

  write(line) {
    this.emit((this.wrote ? "\n" : "") + line);
    this.wrote = true;
  }

  // Output untouched lines up to (not including) index `end`.
  fill(end) {
    while (this.next < end && this.next < this.lines.length) {
      const l = this.lines[this.next++];
      this.write(l.raw); // blank/static line, or untranslated fallback
    }
  }

  flushHeld() {
    if (this.heldId < 0) return;
    this.fill(this.heldId);
    const l = this.lines[this.heldId];
    const restored = restore(this.heldText.trim(), l.tokens);
    const tokensOk = tokensKept(this.heldText, l.tokens);
    const echo = !!restored && tokensOk && collapseWs(restored) === collapseWs(l.body);
    // Two ways a "translation" is not a translation: an echo of the source
    // line, or a reply that dropped (or hallucinated) a {{Un}} token - the
    // visible text would lose the URL / inline code / link target. Both fall
    // back to the original line and leave the line counted as missing - except
    // an echo of a line that plausibly needed no translation (a name, an
    // acronym, a command, a bare URL; see mayStayUntranslated), or of a line that
    // is already in the target language, which is the correct output: it is
    // written as the source had it and counts as done.
    const usable = !!restored && tokensOk && (!echo || mayStayUntranslated(l.safe, this.target));
    const translatedText = usable ? (echo ? l.body : restored) : "";
    if (translatedText) this.translated++;
    this.write(`${l.prefix}${translatedText || l.body}${l.trailingWhitespace}`);
    this.next = this.heldId + 1;
    this.heldId = -1;
    this.heldText = "";
  }

  // Append a wrapped-continuation chunk to the held line's translation. CJK
  // scripts write no spaces between words: a model wrapping a long
  // Chinese/Japanese/Korean line must be re-joined WITHOUT the inserted
  // space (你好世 + 界 -> 你好世界); spaced scripts keep it.
  holdContinuation(t) {
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const sep = cjk.test(this.heldText.slice(-1)) && cjk.test(t[0]) ? "" : " ";
    this.heldText += sep + t;
  }

  handleLine(line) {
    const m = line.match(TAG_RE);
    if (m) {
      const id = Number(m[1]) - 1;
      const pendingPreFlush = id >= this.next && id < this.lines.length && this.lines[id].translatable;
      if (!pendingPreFlush && this.heldId >= 0 && !this.skipping && line.trim()) {
        // A tag that does not name a pending line, while a translation is
        // being collected: the model DROPPED its batch tag and the text
        // itself happens to start with "[n]" (e.g. the source line began
        // with a citation marker). Treating it as a tag silently skipped the
        // text; keep the whole line as the held line's continuation - the
        // token and echo checks below still guard what is kept. Residual
        // ambiguity (it could be the NEXT line's full reply) is accepted:
        // the text is preserved either way (round-17 #16).
        this.holdContinuation(line.trim());
        return;
      }
      this.flushHeld();
      const pending = id >= this.next && id < this.lines.length && this.lines[id].translatable;
      if (pending) {
        this.heldId = id;
        this.heldText = m[2];
        this.skipping = false;
      } else {
        this.skipping = true; // duplicate or unknown id
      }
      return;
    }
    // Untagged text: treat as a wrapped continuation of the current line.
    if (this.heldId >= 0 && !this.skipping && line.trim()) {
      this.holdContinuation(line.trim());
    }
  }

  push(delta) {
    this.buf += delta;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      this.handleLine(this.buf.slice(0, nl));
      this.buf = this.buf.slice(nl + 1);
    }
  }

  // End of one batch's reply: process what is buffered, but do not fill the
  // rest of the document yet - the next batch continues from here.
  endBatch() {
    if (this.buf) this.handleLine(this.buf);
    this.buf = "";
    this.flushHeld();
    this.skipping = false;
  }

  finish() {
    if (this.buf) this.handleLine(this.buf);
    this.buf = "";
    this.flushHeld();
    this.fill(this.lines.length);
  }
}
