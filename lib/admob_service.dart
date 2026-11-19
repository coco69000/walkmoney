import 'dart:async';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_dotenv/flutter_dotenv.dart';
import 'package:get/get.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

class AdMobService {
  static RewardedAd? _rewardedAd;
  static bool _isAdLoading = false;
  static final List<VoidCallback> _pendingOnLoaded = [];
  static final List<Function(LoadAdError)> _pendingOnFailed = [];

  /// ID de bloc d'annonces vidéo avec récompense (Rewarded Video)
  static String get rewardedAdUnitId {
    final envId = Platform.isAndroid
        ? dotenv.env['ADMOB_REWARDED_ANDROID']
        : dotenv.env['ADMOB_REWARDED_IOS'];
    if (envId != null && envId.trim().isNotEmpty) {
      return envId.trim();
    }
    if (Platform.isAndroid) {
      return 'ca-app-pub-6212521202047182/9758852702';
    }
    // Sur iOS : ne jamais utiliser l'ID de test Google en production silencieusement
    if (!kReleaseMode) {
      return 'ca-app-pub-3940256099942544/1712485313';
    }
    debugPrint(
        '❌ AdMob iOS: ADMOB_REWARDED_IOS manquant dans .env en mode Release !');
    return '';
  }

  /// Demande le consentement RGPD/UMP (EEE/UK) puis initialise le SDK Google Mobile Ads
  static Future<void> initialize() async {
    try {
      await _requestUmpConsent();
      final bool canRequestAds =
          await ConsentInformation.instance.canRequestAds();
      if (canRequestAds) {
        await MobileAds.instance.initialize();
        debugPrint('✅ AdMob: SDK initialisé avec succès');
        loadRewardedAd(); // Pré-charge la première publicité
      } else {
        debugPrint('⚠️ AdMob: Consentement non accordé, annonces désactivées.');
      }
    } catch (e) {
      debugPrint('❌ AdMob: Erreur initialisation SDK: $e');
    }
  }

  /// Flux Google UMP (User Messaging Platform) pour conformité RGPD/EEE
  static Future<void> _requestUmpConsent() async {
    final completer = Completer<void>();
    try {
      final params = ConsentRequestParameters();
      ConsentInformation.instance.requestConsentInfoUpdate(
        params,
        () async {
          try {
            await ConsentForm.loadAndShowConsentFormIfRequired((formError) {
              if (formError != null) {
                debugPrint('⚠️ AdMob UMP formError: ${formError.message}');
              }
              if (!completer.isCompleted) completer.complete();
            });
          } catch (e) {
            debugPrint('⚠️ AdMob UMP loadAndShow error: $e');
            if (!completer.isCompleted) completer.complete();
          }
        },
        (FormError error) {
          debugPrint(
              '⚠️ AdMob UMP requestConsentInfoUpdate error: ${error.message}');
          if (!completer.isCompleted) completer.complete();
        },
      );
      await completer.future.timeout(
        const Duration(seconds: 8),
        onTimeout: () {
          if (!completer.isCompleted) completer.complete();
        },
      );
    } catch (e) {
      debugPrint('⚠️ AdMob UMP exception: $e');
    }
  }

  /// Pré-chargement de l'annonce récompensée en mémoire
  static void loadRewardedAd({
    VoidCallback? onLoaded,
    Function(LoadAdError)? onFailed,
  }) {
    if (_rewardedAd != null) {
      if (onLoaded != null) onLoaded();
      return;
    }
    if (onLoaded != null) _pendingOnLoaded.add(onLoaded);
    if (onFailed != null) _pendingOnFailed.add(onFailed);
    if (_isAdLoading) return;

    final unitId = rewardedAdUnitId;
    if (unitId.isEmpty) {
      final err = LoadAdError(-1, 'AdMobService',
          'ADMOB_REWARDED_IOS manquant en production', null);
      final failedCbs = List<Function(LoadAdError)>.from(_pendingOnFailed);
      _pendingOnLoaded.clear();
      _pendingOnFailed.clear();
      for (final cb in failedCbs) {
        cb(err);
      }
      return;
    }

    _isAdLoading = true;
    debugPrint('📡 AdMob: Chargement Rewarded Ad avec ID: $unitId');

    RewardedAd.load(
      adUnitId: unitId,
      request: const AdRequest(),
      rewardedAdLoadCallback: RewardedAdLoadCallback(
        onAdLoaded: (ad) {
          _rewardedAd = ad;
          _isAdLoading = false;
          debugPrint('✅ AdMob: Rewarded Ad chargée avec succès.');
          final loadedCbs = List<VoidCallback>.from(_pendingOnLoaded);
          _pendingOnLoaded.clear();
          _pendingOnFailed.clear();
          for (final cb in loadedCbs) {
            cb();
          }
        },
        onAdFailedToLoad: (error) {
          _rewardedAd = null;
          _isAdLoading = false;
          debugPrint('❌ AdMob: Échec chargement pub: $error');
          final failedCbs = List<Function(LoadAdError)>.from(_pendingOnFailed);
          _pendingOnLoaded.clear();
          _pendingOnFailed.clear();
          for (final cb in failedCbs) {
            cb(error);
          }
        },
      ),
    );
  }

  /// Affiche l'annonce si disponible et appelle le callback de récompense
  static void showRewardedAd({
    required Function(RewardItem reward) onUserEarnedReward,
    VoidCallback? onAdFailedToShow,
    VoidCallback? onAdClosed,
  }) {
    if (_rewardedAd == null) {
      debugPrint(
          '⚠️ AdMob: Aucune pub disponible. Tentative de rechargement...');
      loadRewardedAd();
      if (onAdFailedToShow != null) onAdFailedToShow();
      return;
    }

    _rewardedAd!.fullScreenContentCallback = FullScreenContentCallback(
      onAdDismissedFullScreenContent: (ad) {
        ad.dispose();
        _rewardedAd = null;
        loadRewardedAd(); // Recharger immédiatement pour la prochaine fois
        if (onAdClosed != null) onAdClosed();
      },
      onAdFailedToShowFullScreenContent: (ad, error) {
        debugPrint('❌ AdMob: Échec affichage pub: $error');
        ad.dispose();
        _rewardedAd = null;
        loadRewardedAd();
        if (onAdFailedToShow != null) onAdFailedToShow();
      },
    );

    _rewardedAd!.show(
      onUserEarnedReward: (adWithoutView, reward) {
        debugPrint(
            '🎉 AdMob: Récompense obtenue : ${reward.amount} ${reward.type}');
        onUserEarnedReward(reward);
      },
    );
  }

  /// Charge et affiche avec dialogue d'attente fluide si la pub n'était pas encore préchargée
  static Future<void> showRewardedAdWithFallback({
    required BuildContext context,
    required VoidCallback onRewardGranted,
  }) async {
    if (_rewardedAd != null) {
      showRewardedAd(
        onUserEarnedReward: (_) {
          onRewardGranted();
        },
        onAdFailedToShow: () {
          if (context.mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text('adCannotLaunchVideo'.tr),
                backgroundColor: Colors.orange,
              ),
            );
          }
        },
      );
      return;
    }

    // Afficher un loader pendant le chargement rapide
    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (_) => Center(
        child: Card(
          color: Colors.white,
          shape: const RoundedRectangleBorder(
              borderRadius: BorderRadius.all(Radius.circular(16))),
          child: Padding(
            padding:
                const EdgeInsets.symmetric(horizontal: 28.0, vertical: 20.0),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const CircularProgressIndicator(color: Color(0xFF2E7D32)),
                const SizedBox(height: 16),
                Text(
                  'adLoading'.tr,
                  style: const TextStyle(
                      fontWeight: FontWeight.bold, fontSize: 14),
                ),
              ],
            ),
          ),
        ),
      ),
    );

    final completer = Completer<bool>();

    loadRewardedAd(
      onLoaded: () {
        if (!completer.isCompleted) completer.complete(true);
      },
      onFailed: (_) {
        if (!completer.isCompleted) completer.complete(false);
      },
    );

    // Timeout de 6 secondes max pour ne pas bloquer l'utilisateur
    final bool loaded = await completer.future.timeout(
      const Duration(seconds: 6),
      onTimeout: () => false,
    );

    if (context.mounted && Navigator.canPop(context)) {
      Navigator.pop(context); // Ferme le loader
    }

    if (loaded && _rewardedAd != null) {
      showRewardedAd(
        onUserEarnedReward: (_) {
          onRewardGranted();
        },
        onAdFailedToShow: () {
          if (context.mounted) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(
                content: Text('adCouldNotStart'.tr),
                backgroundColor: Colors.orange,
              ),
            );
          }
        },
      );
    } else {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('adNotAvailableCurrently'.tr),
            backgroundColor: Colors.orange,
          ),
        );
      }
    }
  }
}
