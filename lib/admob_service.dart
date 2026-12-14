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
  static bool _isShowingAd = false;
  static bool _canRequestAds = false;
  static bool _sdkInitialized = false;
  static final List<VoidCallback> _pendingOnLoaded = [];
  static final List<Function(LoadAdError)> _pendingOnFailed = [];

  /// ID de bloc d'annonces vidéo avec récompense (Rewarded Video)
  static String get rewardedAdUnitId {
    if (kIsWeb) return '';
    // Toujours utiliser les IDs de test officiels Google en mode Debug / Profile (!kReleaseMode)
    // pour éviter toute suspension du compte AdMob pour trafic invalide.
    if (!kReleaseMode) {
      return Platform.isAndroid
          ? 'ca-app-pub-3940256099942544/5224354917'
          : 'ca-app-pub-3940256099942544/1712485313';
    }
    final envId = dotenv.isInitialized
        ? (Platform.isAndroid
            ? dotenv.env['ADMOB_REWARDED_ANDROID']
            : dotenv.env['ADMOB_REWARDED_IOS'])
        : null;
    if (envId != null && envId.trim().isNotEmpty) {
      return envId.trim();
    }
    if (Platform.isAndroid) {
      return 'ca-app-pub-6212521202047182/9758852702';
    }
    debugPrint(
        '❌ AdMob iOS: ADMOB_REWARDED_IOS manquant dans .env en mode Release !');
    return '';
  }

  /// Demande le consentement RGPD/UMP (EEE/UK) puis initialise le SDK Google Mobile Ads
  static Future<void> initialize() async {
    if (kIsWeb) return;
    try {
      await _requestUmpConsent();
      _canRequestAds = await ConsentInformation.instance.canRequestAds();
      if (_canRequestAds) {
        await MobileAds.instance.initialize();
        _sdkInitialized = true;
        debugPrint('✅ AdMob: SDK initialisé avec succès');
        loadRewardedAd(); // Pré-charge la première publicité
      } else {
        debugPrint('⚠️ AdMob: Consentement non accordé, annonces désactivées.');
      }
    } catch (e) {
      debugPrint('❌ AdMob: Erreur initialisation SDK: $e');
    }
  }

  /// Indique si le bouton "Modifier mes choix publicitaires" (RGPD UMP) est requis
  static Future<bool> isPrivacyOptionsRequired() async {
    if (kIsWeb) return false;
    try {
      final status = await ConsentInformation.instance
          .getPrivacyOptionsRequirementStatus();
      return status == PrivacyOptionsRequirementStatus.required;
    } catch (_) {
      return false;
    }
  }

  /// Ouvre le formulaire officiel Google UMP pour modifier les choix publicitaires
  static Future<void> showPrivacyOptionsForm() async {
    if (kIsWeb) return;
    final completer = Completer<void>();
    try {
      ConsentForm.showPrivacyOptionsForm((FormError? formError) async {
        if (formError != null) {
          debugPrint('⚠️ AdMob UMP privacyOptions error: ${formError.message}');
        }
        try {
          _canRequestAds = await ConsentInformation.instance.canRequestAds();
          if (_canRequestAds && !_sdkInitialized) {
            await MobileAds.instance.initialize();
            _sdkInitialized = true;
            loadRewardedAd();
          }
        } catch (_) {}
        if (!completer.isCompleted) completer.complete();
      });
      await completer.future.timeout(
        const Duration(seconds: 15),
        onTimeout: () {
          if (!completer.isCompleted) completer.complete();
        },
      );
    } catch (e) {
      debugPrint('⚠️ AdMob UMP showPrivacyOptionsForm exception: $e');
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
            await ConsentForm.loadAndShowConsentFormIfRequired((formError) async {
              if (formError != null) {
                debugPrint('⚠️ AdMob UMP formError: ${formError.message}');
              }
              // Si le formulaire a été validé après le timeout initial, initialiser le SDK ici
              try {
                _canRequestAds = await ConsentInformation.instance.canRequestAds();
                if (_canRequestAds && !_sdkInitialized) {
                  await MobileAds.instance.initialize();
                  _sdkInitialized = true;
                  debugPrint('✅ AdMob: SDK initialisé après validation différée UMP');
                  loadRewardedAd();
                }
              } catch (_) {}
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

    if (!_canRequestAds || !_sdkInitialized) {
      final err = LoadAdError(-2, 'AdMobService',
          'Consentement publicitaire non accordé ou SDK non initialisé', null);
      final failedCbs = List<Function(LoadAdError)>.from(_pendingOnFailed);
      _pendingOnLoaded.clear();
      _pendingOnFailed.clear();
      for (final cb in failedCbs) {
        cb(err);
      }
      return;
    }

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
    final ad = _rewardedAd;
    if (ad == null || _isShowingAd) {
      debugPrint(
          '⚠️ AdMob: Aucune pub disponible ou déjà en cours d\'affichage. Tentative de rechargement...');
      if (!_isShowingAd) loadRewardedAd();
      if (onAdFailedToShow != null) onAdFailedToShow();
      return;
    }

    // Consommer immédiatement la référence pour éviter tout double-affichage concurrent
    _rewardedAd = null;
    _isShowingAd = true;

    ad.fullScreenContentCallback = FullScreenContentCallback(
      onAdDismissedFullScreenContent: (dismissedAd) {
        _isShowingAd = false;
        dismissedAd.dispose();
        loadRewardedAd(); // Recharger immédiatement pour la prochaine fois
        if (onAdClosed != null) onAdClosed();
      },
      onAdFailedToShowFullScreenContent: (failedAd, error) {
        _isShowingAd = false;
        debugPrint('❌ AdMob: Échec affichage pub: $error');
        failedAd.dispose();
        loadRewardedAd();
        if (onAdFailedToShow != null) onAdFailedToShow();
      },
    );

    ad.show(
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

    // Vérifier AVANT d'ouvrir le loader si les pubs peuvent réellement être chargées
    if (!_canRequestAds || !_sdkInitialized || rewardedAdUnitId.isEmpty) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('adNotAvailableCurrently'.tr),
            backgroundColor: Colors.orange,
          ),
        );
      }
      return;
    }

    // Afficher un loader pendant le chargement rapide
    BuildContext? dialogContext;
    bool loaderShouldBeClosed = false;
    bool loaderClosed = false;

    void closeLoaderSafely() {
      loaderShouldBeClosed = true;
      if (!loaderClosed && dialogContext != null && dialogContext!.mounted) {
        loaderClosed = true;
        Navigator.of(dialogContext!, rootNavigator: true).pop();
      }
    }

    showDialog(
      context: context,
      barrierDismissible: false,
      useRootNavigator: true,
      builder: (ctx) {
        dialogContext = ctx;
        if (loaderShouldBeClosed && !loaderClosed) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            closeLoaderSafely();
          });
        }
        return PopScope(
          canPop: false,
          child: Center(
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
      },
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

    closeLoaderSafely();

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
